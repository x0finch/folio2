import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Capability, type Usage, WAKE } from "../src";
import { budget } from "../src/capabilities/budget";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

const TOKYO = "Asia/Tokyo";
/** Tokyo is UTC+9 all year, so its day turns over at 15:00 UTC. */
const TOKYO_MIDNIGHT = 15 * HOUR;

const spend = (tokens: number): Usage => ({ inputTokens: tokens - 100, outputTokens: 100 });

describe("it lives within a daily budget the system enforces", () => {
  it("stops when the budget is spent, and goes on after midnight", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_200)));
        yield* bot.drain;
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", text: "w1", dueAt: HOUR });
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        yield* TestClock.adjust(22 * HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
        expect(rig.brain.inputs.at(-1)?.trigger.kind).toBe(WAKE);
      }),
    ));

  it("still answers its owner, by the system, without spending tokens", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_000)));
        yield* bot.drain;
        yield* TestClock.adjust(20 * HOUR);
        yield* bot.receive({ id: "m1", provenance: "owner", text: "net worth?" });
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        expect(rig.transport.delivered()).toHaveLength(1);
        const text = rig.transport.delivered()[0]?.text;
        expect(text).toContain("daily budget of 1000 tokens is spent");
        expect(text).toContain("resets at 00:00 UTC, in about 4 h 0 min");
        expect(yield* rig.store.events(OWNER, { status: "cancelled" })).toMatchObject([
          { id: "m1", reason: "daily token budget spent" },
        ]);
      }),
    ));

  it("resets with the day in its owner's time zone, not in UTC", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, timeZone: TOKYO })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_200)), say("", "", spend(300)));
        yield* bot.drain;
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", text: "w1", dueAt: HOUR });
        yield* TestClock.adjust(TOKYO_MIDNIGHT - HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
        const docs = yield* rig.store.docs(OWNER, "budget");
        expect(docs.map((doc) => [doc.key, JSON.parse(doc.body)])).toEqual([
          ["1970-01-01", { tokens: 1_200 }],
          ["1970-01-02", { tokens: 300 }],
        ]);
      }),
    ));

  it("adds up what every run of the day spent", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(
          say("", "", spend(400)),
          say("one", "", spend(400)),
          say("two", "", spend(400)),
        );
        yield* bot.drain;
        for (const id of ["m1", "m2", "m3"]) {
          yield* bot.receive({ id, provenance: "owner", text: id });
          yield* bot.drain;
        }
        expect(rig.brain.inputs).toHaveLength(3);
        expect(rig.transport.delivered().map((message) => message.text)).toEqual([
          "one",
          "two",
          expect.stringContaining("budget"),
        ]);
        expect((yield* rig.store.doc(OWNER, "budget", "1970-01-01"))?.body).toBe(
          JSON.stringify({ tokens: 1_200 }),
        );
      }),
    ));

  it("can look up its own status", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, timeZone: TOKYO })]);
        const bot = yield* rig.boot();
        let status: unknown;
        rig.brain.script(say("", "", spend(300)), (input) =>
          Effect.gen(function* () {
            status = yield* callTool(input, "get_my_status");
            return SILENT;
          }),
        );
        yield* bot.drain;
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 5 * HOUR });
        yield* bot.receive({ id: "m1", provenance: "owner", text: "how are you?" });
        yield* bot.drain;
        expect(status).toEqual({
          tokens_spent_today: 300,
          daily_token_limit: 1_000,
          tokens_left: 700,
          pending_events: 1,
          local_time: "1970-01-01 09:00 (Thursday), Asia/Tokyo",
        });
      }),
    ));

  it("starts every run knowing what it has spent", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(300)));
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.picture).toContainEqual({
          title: "Your token budget",
          body: "Spent 0 of 1000 tokens today; it resets at midnight UTC.",
        });
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hi" });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.picture).toContainEqual({
          title: "Your token budget",
          body: "Spent 300 of 1000 tokens today; it resets at midnight UTC. Your last run cost 300 tokens.",
        });
      }),
    ));

  it("knows what its last run cost, looking past runs that never reached the brain", () =>
    run(
      Effect.gen(function* () {
        const quiet: Capability = {
          name: "quiet",
          handle: { noop: () => Effect.succeed({ _tag: "Skip" }) },
        };
        const rig = makeRig([budget({ dailyTokens: 100_000 }), quiet]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(300)), say("", "", spend(6_200)));
        yield* bot.drain;
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hi" });
        yield* bot.drain;
        yield* bot.receive({ id: "n1", kind: "noop", provenance: "self" });
        yield* bot.receive({ id: "m2", provenance: "owner", text: "and now?" });
        yield* bot.drain;
        const body = rig.brain.inputs
          .at(-1)
          ?.picture.find((section) => section.title === "Your token budget")?.body;
        expect(body).toContain("Spent 6500 of 100000 tokens today");
        expect(body).toContain("Your last run cost 6,200 tokens.");
      }),
    ));

  it("reads a damaged budget record as nothing spent instead of breaking", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        yield* rig.store.commit([
          {
            _tag: "DocPut",
            doc: {
              owner: OWNER,
              namespace: "budget",
              key: "1970-01-01",
              body: "{not json",
              version: 1,
              provenance: "self",
              updatedAt: 0,
            },
          },
        ]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(300)));
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        expect((yield* rig.store.doc(OWNER, "budget", "1970-01-01"))?.body).toBe(
          JSON.stringify({ tokens: 300 }),
        );
      }),
    ));
});
