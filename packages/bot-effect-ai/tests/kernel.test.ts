import { MESSAGE, makeBot, WAKE } from "@folio/bot";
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
import { calls, type Fake, finishes, type Seen, startFake } from "./fakes";
import { brainLayer, KEYS, MODELS, OWNER, refOf } from "./rig";

const MINUTE = 60_000;
const RECENT = "## What happened recently";

let anthropic: Fake;
let openrouter: Fake;

beforeEach(async () => {
  [anthropic, openrouter] = await Promise.all([startFake("anthropic"), startFake("openrouter")]);
});

afterEach(async () => {
  await Promise.all([anthropic.close(), openrouter.close()]);
});

const recentOf = (request: Seen | undefined): string => {
  const system = request?.system ?? "";
  const start = system.indexOf(RECENT);
  const end = system.indexOf("\n\n## ", start + RECENT.length);
  return system.slice(start, end);
};

/** A real bot whose owner has keys for Anthropic and OpenRouter, and Anthropic as the default. */
const rig = () => {
  const store = makeMemoryStore();
  const transport = makeRecordingTransport();
  const layer = Layer.mergeAll(
    memoryStoreLayer(store),
    recordingTransportLayer(transport),
    brainLayer([anthropic, openrouter]),
    Logger.layer([]),
    TestClock.layer(),
  );
  return { store, transport, layer };
};

it("a bot on this brain introduces itself, answers its owner, and wakes when it said it would", () => {
  const { store, transport, layer } = rig();
  const fake = anthropic;

  return Effect.runPromise(
    Effect.gen(function* () {
      const bot = yield* makeBot({ owner: OWNER, capabilities: [conversation(), schedule()] });

      fake.script(finishes("Hello, I am your portfolio bot.", "Introduced myself to my owner."));
      yield* bot.drain;
      expect(transport.delivered()).toMatchObject([
        { text: "Hello, I am your portfolio bot.", reply: false },
      ]);
      expect(fake.requests[0]?.instruction).toContain("This is your first run.");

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
      expect(fake.requests[1]?.instruction).toContain("How is ETH?");
      expect(recentOf(fake.requests[1])).toContain("Introduced myself to my owner.");
      expect(fake.requests[2]?.toolResults).toMatchObject([{ isError: false }]);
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
      expect(fake.requests[3]?.instruction).toContain("check the ETH long again");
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
      expect(runs.map((run) => run.model)).toEqual(Array(3).fill(refOf("anthropic")));
      expect(runs[1]?.toolCalls).toEqual([{ name: "wake_me", ok: true }]);
      expect(openrouter.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer)),
  );
});

it("answers on the model its owner picked for the conversation, and wakes on the default", () => {
  const { store, transport, layer } = rig();

  return Effect.runPromise(
    Effect.gen(function* () {
      const bot = yield* makeBot({ owner: OWNER, capabilities: [conversation(), schedule()] });

      anthropic.script(finishes("Hello.", "Introduced myself to my owner."));
      yield* bot.drain;
      expect(anthropic.requests).toHaveLength(1);

      openrouter.script(
        calls("wake_me", { in_minutes: 30, note: "check the ETH long again" }),
        finishes("ETH is fine.", "Owner asked about ETH on a model they picked; set a wake-up."),
      );
      yield* bot.receive({
        id: "m1",
        provenance: "owner",
        text: "How is ETH?",
        model: refOf("openrouter"),
      });
      yield* bot.drain;
      expect(openrouter.requests).toHaveLength(2);
      expect(anthropic.requests).toHaveLength(1);
      expect(openrouter.requests[0]).toMatchObject({
        key: KEYS.openrouter,
        model: MODELS.openrouter,
      });
      expect(openrouter.requests[0]?.instruction).toContain("How is ETH?");
      expect(recentOf(openrouter.requests[0])).toContain("Introduced myself to my owner.");
      expect(transport.delivered().at(-1)).toMatchObject({ text: "ETH is fine.", reply: true });

      anthropic.script(finishes("", "Woke up and checked the ETH long; nothing changed."));
      yield* TestClock.adjust(30 * MINUTE);
      yield* bot.drain;
      expect(openrouter.requests).toHaveLength(2);
      expect(anthropic.requests).toHaveLength(2);
      expect(anthropic.requests[1]).toMatchObject({
        key: KEYS.anthropic,
        model: MODELS.anthropic,
      });
      expect(anthropic.requests[1]?.instruction).toContain("check the ETH long again");
      expect(recentOf(anthropic.requests[1])).toContain(
        "Owner asked about ETH on a model they picked; set a wake-up.",
      );

      const runs = (yield* store.runs(OWNER, 10)).toReversed();
      expect(runs.map((run) => [run.kind, run.status, run.model])).toEqual([
        ["first-run", "ok", refOf("anthropic")],
        [MESSAGE, "ok", refOf("openrouter")],
        [WAKE, "ok", refOf("anthropic")],
      ]);
      expect((yield* bot.timeline(10)).map((entry) => entry.model)).toEqual([
        refOf("anthropic"),
        refOf("openrouter"),
        refOf("anthropic"),
      ]);
    }).pipe(Effect.provide(layer)),
  );
});
