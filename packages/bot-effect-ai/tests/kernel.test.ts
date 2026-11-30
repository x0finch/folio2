import { makeBot, WAKE } from "@folio/bot";
import { conversation, schedule } from "@folio/bot/capabilities";
import {
  makeMemoryStore,
  makeRecordingTransport,
  memoryStoreLayer,
  recordingTransportLayer,
} from "@folio/bot/testing";
import { Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  blocksOf,
  calls,
  type FakeAnthropic,
  type FakeRequest,
  finishes,
  startFakeAnthropic,
  systemOf,
  toolResultsOf,
} from "./fake-anthropic";
import { brainLayer, OWNER } from "./rig";

const MINUTE = 60_000;
const RECENT = "## What happened recently";

let fake: FakeAnthropic;

beforeEach(async () => {
  fake = await startFakeAnthropic();
});

afterEach(async () => {
  await fake.close();
});

const recentOf = (request: FakeRequest | undefined): string => {
  const system = request === undefined ? "" : systemOf(request);
  const start = system.indexOf(RECENT);
  const end = system.indexOf("\n\n## ", start + RECENT.length);
  return system.slice(start, end);
};

const instructionOf = (request: FakeRequest | undefined): string =>
  JSON.stringify(blocksOf(request?.body.messages[0]));

it("a bot on this brain introduces itself, answers its owner, and wakes when it said it would", () => {
  const store = makeMemoryStore();
  const transport = makeRecordingTransport();
  const layer = Layer.mergeAll(
    memoryStoreLayer(store),
    recordingTransportLayer(transport),
    brainLayer(fake),
    Logger.layer([]),
    TestClock.layer(),
  );

  return Effect.runPromise(
    Effect.gen(function* () {
      const bot = yield* makeBot({ owner: OWNER, capabilities: [conversation(), schedule()] });

      fake.script(finishes("Hello, I am your portfolio bot.", "Introduced myself to my owner."));
      yield* bot.drain;
      expect(transport.delivered()).toMatchObject([
        { text: "Hello, I am your portfolio bot.", reply: false },
      ]);
      expect(instructionOf(fake.requests[0])).toContain("This is your first run.");

      fake.script(
        calls("wake_me", { in_minutes: 30, note: "check the ETH long again" }),
        finishes(
          "ETH is fine. I will look again in 30 minutes.",
          "Owner asked about ETH; I said it is fine and set a wake-up.",
        ),
      );
      yield* bot.receive({ id: "m1", provenance: "owner", text: "How is ETH?" });
      yield* bot.drain;
      expect(fake.requests).toHaveLength(3);
      expect(instructionOf(fake.requests[1])).toContain("How is ETH?");
      expect(recentOf(fake.requests[1])).toContain("Introduced myself to my owner.");
      expect(toolResultsOf(fake.requests[2])).toMatchObject([{ is_error: false }]);
      expect(transport.delivered().at(-1)).toMatchObject({
        text: "ETH is fine. I will look again in 30 minutes.",
        reply: true,
      });
      const wakes = yield* store.events(OWNER, { status: "pending", kind: WAKE });
      expect(wakes.map((wake) => wake.dueAt)).toContain(30 * MINUTE);

      yield* TestClock.adjust(29 * MINUTE);
      yield* bot.drain;
      expect(fake.requests).toHaveLength(3);

      fake.script(finishes("", "Woke up and checked the ETH long; nothing changed."));
      yield* TestClock.adjust(MINUTE);
      yield* bot.drain;
      expect(fake.requests).toHaveLength(4);
      expect(instructionOf(fake.requests[3])).toContain("check the ETH long again");
      expect(recentOf(fake.requests[3])).toContain("Introduced myself to my owner.");
      expect(recentOf(fake.requests[3])).toContain(
        "Owner asked about ETH; I said it is fine and set a wake-up.",
      );
      expect(transport.delivered()).toHaveLength(2);

      const runs = (yield* store.runs(OWNER, 10)).toReversed();
      expect(runs.map((run) => [run.kind, run.status, run.summary])).toEqual([
        ["first-run", "ok", "Introduced myself to my owner."],
        ["message", "ok", "Owner asked about ETH; I said it is fine and set a wake-up."],
        ["wake", "ok", "Woke up and checked the ETH long; nothing changed."],
      ]);
      expect(runs.map((run) => run.usage)).toEqual([
        { inputTokens: 100, outputTokens: 10 },
        { inputTokens: 200, outputTokens: 20 },
        { inputTokens: 100, outputTokens: 10 },
      ]);
      expect(runs[1]?.toolCalls).toEqual([{ name: "wake_me", ok: true }]);
    }).pipe(Effect.provide(layer)),
  );
});
