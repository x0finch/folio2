import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Capability, FIRST_RUN, type Inbound, MESSAGE, type Usage, WAKE } from "../src";
import { BUDGET_SECTION_TITLE, budget, RECENT_RUNS } from "../src/capabilities/budget";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

const TOKYO = "Asia/Tokyo";
/** Tokyo is UTC+9 all year, so its day turns over at 15:00 UTC. */
const TOKYO_MIDNIGHT = 15 * HOUR;

const TOKYO_RESET = "Fri 2 Jan 1970, 00:00 (Asia/Tokyo)";
const UTC_RESET = "Fri 2 Jan 1970, 00:00 (UTC)";
const PACING =
  "Past the budget you can look at most once every 2 h; pace yourself so you can still look when it matters.";

const spend = (tokens: number): Usage => ({ inputTokens: tokens - 100, outputTokens: 100 });

const budgetSection = (rig: ReturnType<typeof makeRig>) =>
  rig.brain.inputs.at(-1)?.picture.find((section) => section.title === BUDGET_SECTION_TITLE)?.body;

const wake = (id: string, dueAt: number, thread?: string): Inbound => ({
  id,
  kind: WAKE,
  provenance: "self",
  text: id,
  dueAt,
  thread,
});

const startedAt = (rig: ReturnType<typeof makeRig>) =>
  Effect.map(rig.store.runs(OWNER, 20), (runs) => runs.map((one) => one.startedAt).toReversed());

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
        expect(text).toContain("resets at 00:00 UTC, in about 4 h");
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
          state: "within budget",
          tokens_spent_today: 300,
          daily_token_budget: 1_000,
          hard_token_limit: 1_500,
          usual_run_tokens: 300,
          runs_left_at_that_cost: 2,
          over_budget_interval: "2 h",
          resets_at: "Fri 2 Jan 1970, 00:00 (Asia/Tokyo)",
          pending_events: 1,
          local_time: "1970-01-01 09:00 (Thursday), Asia/Tokyo",
        });
      }),
    ));

  it("starts every run knowing what it spent, what a run costs and how many more it can afford", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 10_000, timeZone: TOKYO })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(300)), say("", "", spend(500)));
        yield* bot.drain;
        expect(budgetSection(rig)).toBe(
          `Spent 0 of 10,000 tokens today. The budget resets at ${TOKYO_RESET}. ${PACING}`,
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hi" });
        yield* bot.drain;
        expect(budgetSection(rig)).toBe(
          `Spent 300 of 10,000 tokens today. Your last run cost 300 tokens. At that cost you can afford about 32 more runs before the budget resets at ${TOKYO_RESET}. ${PACING}`,
        );
        yield* bot.receive({ id: "m2", provenance: "owner", text: "and now?" });
        yield* bot.drain;
        expect(budgetSection(rig)).toBe(
          `Spent 800 of 10,000 tokens today. Your last 2 runs cost about 400 tokens each. At that cost you can afford about 23 more runs before the budget resets at ${TOKYO_RESET}. ${PACING}`,
        );
      }),
    ));

  it("takes its usual cost only from its latest runs that reached the brain", () =>
    run(
      Effect.gen(function* () {
        const quiet: Capability = {
          name: "quiet",
          handle: { noop: () => Effect.succeed({ _tag: "Skip" }) },
        };
        const rig = makeRig([budget({ dailyTokens: 100_000 }), quiet]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(9_000)));
        yield* bot.drain;
        for (let n = 1; n <= RECENT_RUNS; n++) {
          rig.brain.script(say("", "", spend(200)));
          yield* bot.receive({ id: `m${n}`, provenance: "owner", text: "hi" });
          yield* bot.receive({ id: `n${n}`, kind: "noop", provenance: "self" });
          yield* bot.drain;
        }
        yield* bot.receive({ id: "last", provenance: "owner", text: "and now?" });
        yield* bot.drain;
        expect(budgetSection(rig)).toContain("Spent 10,000 of 100,000 tokens today.");
        expect(budgetSection(rig)).toContain("Your last 5 runs cost about 200 tokens each.");
        expect(budgetSection(rig)).toContain("about 450 more runs");
      }),
    ));

  it("is not thrown by one heavy run among its recent ones: it neither slows down nor miscounts", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 10_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(200)));
        yield* bot.drain;
        for (const [id, tokens] of [
          ["m1", 200],
          ["m2", 200],
          ["m3", 200],
          ["m4", 5_000],
        ] as const) {
          rig.brain.script(say("", "", spend(tokens)));
          yield* bot.receive({ id, provenance: "owner", text: "hi" });
          yield* bot.drain;
        }
        yield* bot.receive(wake("w1", 10 * MINUTE));
        yield* TestClock.adjust(10 * MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.trigger.kind).toBe(WAKE);
        expect(budgetSection(rig)).toContain("Spent 5,800 of 10,000 tokens today.");
        expect(budgetSection(rig)).toContain("Your last 5 runs cost about 200 tokens each.");
        expect(budgetSection(rig)).toContain("about 21 more runs");
      }),
    ));

  it("keeps its own count as its own, whatever started the run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(say("", "", spend(300)));
        yield* bot.receive({ id: "hook", provenance: "outside", text: "price alert" });
        yield* bot.drain;
        expect(yield* rig.store.doc(OWNER, "budget", "1970-01-01")).toMatchObject({
          body: JSON.stringify({ tokens: 300 }),
          provenance: "self",
        });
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

describe("past its daily budget it slows down instead of going blind", () => {
  it("is already paced when one more run at its usual cost would cross the daily budget", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(600)));
        yield* bot.drain;
        yield* bot.receive(wake("w1", HOUR));
        yield* TestClock.adjust(2 * HOUR - MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(yield* startedAt(rig)).toEqual([0, 2 * HOUR]);
        expect(budgetSection(rig)).toBe(
          `Spent 600 of 1,000 tokens today. Your last run cost 600 tokens. One more run takes you over today's budget: you can look at most once every 2 h until it resets at ${UTC_RESET}. Messages from your owner are still answered. At 1,500 tokens everything stops until then, about 1 more run at that cost.`,
        );
      }),
    ));

  it("looks no more often than the interval when wake-ups fall due close together", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([
          budget({ dailyTokens: 1_000, hardTokens: 100_000, overBudgetIntervalMs: 3 * HOUR }),
        ]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_100)));
        yield* bot.drain;
        yield* bot.receive(wake("w1", 10 * MINUTE));
        yield* bot.receive(wake("w2", 20 * MINUTE, "another thread"));
        yield* bot.receive(wake("w3", 30 * MINUTE, "a third thread"));
        for (let hour = 0; hour < 10; hour++) {
          yield* TestClock.adjust(HOUR);
          yield* bot.drain;
        }
        expect(yield* startedAt(rig)).toEqual([0, 3 * HOUR, 6 * HOUR, 9 * HOUR]);
      }),
    ));

  it("still answers its owner with the brain, and says in its picture that it is over budget", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, hardTokens: 100_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_100)), say("You are worth 1234 USD."));
        yield* bot.drain;
        yield* bot.receive(wake("w1", 10 * MINUTE));
        yield* TestClock.adjust(30 * MINUTE);
        yield* bot.receive({ id: "m1", provenance: "owner", text: "net worth?" });
        yield* bot.drain;
        expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual([FIRST_RUN, MESSAGE]);
        expect(rig.transport.delivered()).toMatchObject([
          { text: "You are worth 1234 USD.", reply: true },
        ]);
        expect(budgetSection(rig)).toContain(
          `You are over today's budget: you can look at most once every 2 h until it resets at ${UTC_RESET}. Messages from your owner are still answered.`,
        );
      }),
    ));

  it("runs a wake-up due after the daily budget is spent, once the interval has passed", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, hardTokens: 100_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_100)));
        yield* bot.drain;
        yield* bot.receive(wake("w1", 5 * HOUR));
        yield* TestClock.adjust(5 * HOUR);
        yield* bot.drain;
        expect(yield* startedAt(rig)).toEqual([0, 5 * HOUR]);
      }),
    ));

  it("is paced no longer than the day lasts", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, hardTokens: 100_000 })]);
        yield* TestClock.adjust(23 * HOUR);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(1_100)));
        yield* bot.drain;
        yield* bot.receive(wake("w1", 23 * HOUR + MINUTE));
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        yield* TestClock.adjust(HOUR - MINUTE);
        yield* bot.drain;
        expect(yield* startedAt(rig)).toEqual([23 * HOUR, 24 * HOUR]);
      }),
    ));

  it("does nothing but tell its owner so from the hard limit until the next local day", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000, hardTokens: 2_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(900)), say("first answer", "", spend(900)));
        yield* bot.drain;
        yield* bot.receive({ id: "m1", provenance: "owner", text: "one" });
        yield* bot.drain;
        yield* bot.receive(wake("w1", HOUR));
        yield* TestClock.adjust(12 * HOUR);
        yield* bot.receive({ id: "m2", provenance: "owner", text: "two" });
        yield* bot.drain;
        yield* TestClock.adjust(12 * HOUR - MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
        expect(rig.transport.delivered()).toMatchObject([
          { text: "first answer" },
          { text: expect.stringContaining("budget of 1000 tokens is spent"), system: true },
        ]);
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(yield* startedAt(rig)).toEqual([0, 0, 24 * HOUR]);
      }),
    ));

  it("starts an untouched day whatever yesterday's runs cost", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "", spend(5_000)));
        yield* bot.drain;
        yield* bot.receive(wake("w1", HOUR));
        yield* TestClock.adjust(24 * HOUR);
        yield* bot.drain;
        expect(yield* startedAt(rig)).toEqual([0, 24 * HOUR]);
      }),
    ));
});
