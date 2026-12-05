import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import type { Bot, BrainInput } from "../src";
import { onDemand } from "../src/capabilities/on-demand";
import {
  STOP_WATCHING,
  WAIT_FOR_CALLS,
  WATCH_CALL,
  WATCH_SOURCE,
  type WatchReading,
  watch,
} from "../src/capabilities/watch";
import { callTool, SILENT, say } from "../src/testing";
import { MINUTE, makeRig, OWNER, run } from "./rig";

const FEED = "https://news.example/feed";

/** A source whose answer the test sets; it counts how often it was read. */
const makeSource = (first: WatchReading) => {
  const state = { reading: first, reads: 0 };
  return {
    state,
    source: {
      read: () =>
        Effect.sync(() => {
          state.reads += 1;
          return state.reading;
        }),
    },
  };
};

const items = (...ids: ReadonlyArray<string>): WatchReading => ({
  items: ids.map((id) => ({ id, text: `headline ${id}` })),
});

const calls = (results: Array<unknown>, name: string, args: unknown) => (input: BrainInput) =>
  Effect.as(
    Effect.map(callTool(input, name, args), (result) => {
      results.push(result);
    }),
    SILENT,
  );

const ask = (bot: Bot, id: string) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text: "watch it" }), bot.drain);

const tick = (bot: Bot, minutes: number) =>
  Effect.andThen(TestClock.adjust(minutes * MINUTE), bot.drain);

const setUp = (first: WatchReading, args: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const fake = makeSource(first);
    const rig = makeRig([watch({ source: fake.source })]);
    const bot = yield* rig.boot();
    yield* bot.drain;
    const results: Array<unknown> = [];
    rig.brain.script(calls(results, WATCH_SOURCE, { url: FEED, note: "tell the user", ...args }));
    yield* ask(bot, "m1");
    return { fake, rig, bot, results };
  });

describe("a watch names the tools its run needs", () => {
  it("hands the run it starts those tools whole, and refuses a name that is no tool", () =>
    run(
      Effect.gen(function* () {
        const fake = makeSource(items("a"));
        const rig = makeRig([watch({ source: fake.source }), onDemand({ keep: [WATCH_SOURCE] })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            results.push(
              yield* callTool(input, WATCH_SOURCE, { url: FEED, note: "x", tools: ["nope"] }),
            );
            results.push(
              yield* callTool(input, WATCH_SOURCE, {
                url: FEED,
                note: "tell the user",
                tools: ["stop_watching"],
              }),
            );
            return SILENT;
          }),
        );
        yield* ask(bot, "m1");
        expect(results[0]).toEqual({ failed: expect.stringContaining('no tool "nope"') });
        const whole = (input: BrainInput) =>
          input.tools.filter((tool) => tool.deferred !== true).map((tool) => tool.name);
        expect(whole(rig.brain.inputs.at(-1) as BrainInput)).toEqual([WATCH_SOURCE]);
        fake.state.reading = items("a", "b");
        rig.brain.script(() => Effect.succeed(SILENT));
        yield* tick(bot, 15);
        // The run starts from outside data, so it is not offered the tool that sets a watch.
        expect(whole(rig.brain.inputs.at(-1) as BrainInput)).toEqual(["stop_watching"]);
      }),
    ));
});

describe("it waits for a source without the brain", () => {
  it("takes what the source shows now as the starting point and checks quietly", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot, results } = yield* setUp(items("a", "b"));
        expect(results[0]).toMatchObject({ id: "w1", every_minutes: 15, shows_now: 2 });
        const asked = rig.brain.inputs.length;
        yield* tick(bot, 15);
        yield* tick(bot, 15);
        expect(fake.state.reads).toBe(3);
        expect(rig.brain.inputs).toHaveLength(asked);
        expect(rig.transport.delivered()).toHaveLength(0);
        // Quiet checks leave nothing behind: one pending check, and no run of their own.
        expect(yield* rig.store.events(OWNER, { kind: "watch" })).toHaveLength(1);
        expect((yield* rig.store.runs(OWNER, 20)).every((one) => one.kind !== "watch")).toBe(true);
      }),
    ));

  it("wakes the brain with only what is new, as outside data, and delivers its words", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot } = yield* setUp(items("a"));
        fake.state.reading = items("c", "b", "a");
        rig.brain.script(say("Two new headlines."));
        yield* tick(bot, 15);
        const input = rig.brain.inputs.at(-1);
        expect(input?.trigger.provenance).toBe("outside");
        expect(input?.trigger.instruction).toContain("headline c");
        expect(input?.trigger.instruction).toContain("headline b");
        expect(input?.trigger.instruction).not.toContain("headline a");
        expect(rig.transport.delivered()).toMatchObject([{ text: "Two new headlines." }]);
        const asked = rig.brain.inputs.length;
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked);
      }),
    ));

  it("stays asleep for new items that contain none of its terms", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot } = yield* setUp(items("a"), { only_containing: ["STAKING"] });
        const asked = rig.brain.inputs.length;
        fake.state.reading = items("b", "a");
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked);
        fake.state.reading = { items: [{ id: "c", text: "ETH staking yield falls" }] };
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked + 1);
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).not.toContain("headline b");
      }),
    ));

  it("refuses a source it cannot read, and watches nothing", () =>
    run(
      Effect.gen(function* () {
        const { fake, bot, results } = yield* setUp({ failed: "404 Not Found" });
        expect(results[0]).toMatchObject({ failed: expect.stringContaining("404 Not Found") });
        yield* tick(bot, 60);
        expect(fake.state.reads).toBe(1);
      }),
    ));

  it("pauses after failing three times in a row and says so once", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot } = yield* setUp(items("a"));
        const asked = rig.brain.inputs.length;
        fake.state.reading = { failed: "timed out" };
        yield* tick(bot, 15);
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked);
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked + 1);
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain("PAUSED");
        const reads = fake.state.reads;
        yield* tick(bot, 60);
        expect(fake.state.reads).toBe(reads);
      }),
    ));

  it("pauses a watch that fires more often than the burst limit", () =>
    run(
      Effect.gen(function* () {
        const fake = makeSource(items("0"));
        const rig = makeRig([watch({ source: fake.source, burstLimit: 2 })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(calls([], WATCH_SOURCE, { url: FEED, note: "n", every_minutes: 5 }));
        yield* ask(bot, "m1");
        for (const id of ["1", "2", "3"]) {
          fake.state.reading = items(id);
          yield* tick(bot, 5);
        }
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain("PAUSED");
        const reads = fake.state.reads;
        yield* tick(bot, 30);
        expect(fake.state.reads).toBe(reads);
      }),
    ));

  it("stops checking once the watch is stopped", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot } = yield* setUp(items("a"));
        rig.brain.script(calls([], STOP_WATCHING, { id: "w1" }));
        yield* ask(bot, "m2");
        expect(yield* rig.store.docs(OWNER, "watches")).toHaveLength(0);
        yield* tick(bot, 15);
        const reads = fake.state.reads;
        yield* tick(bot, 60);
        expect(fake.state.reads).toBe(reads);
      }),
    ));
});

describe("it waits for a number to cross a level", () => {
  const PRICES = "https://prices.example/btc";
  const price = (usd: unknown): WatchReading => ({ items: [], json: { bitcoin: { usd } } });
  const level = { url: PRICES, number_at: "bitcoin.usd", above: 50_000 };

  it("checks quietly below the level, wakes the brain once when it is crossed, and not again", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot, results } = yield* setUp(price(44_500), level);
        expect(results[0]).toMatchObject({ id: "w1", now: 44_500 });
        const asked = rig.brain.inputs.length;
        fake.state.reading = price(49_999);
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked);
        fake.state.reading = price("50120.5");
        rig.brain.script(say("BTC is back above 50,000."));
        yield* tick(bot, 15);
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain(
          "bitcoin.usd is 50120.5, above 50000",
        );
        expect(rig.transport.delivered()).toMatchObject([{ text: "BTC is back above 50,000." }]);
        const woken = rig.brain.inputs.length;
        fake.state.reading = price(51_000);
        yield* tick(bot, 15);
        fake.state.reading = price(49_000);
        yield* tick(bot, 15);
        fake.state.reading = price(52_000);
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(woken);
      }),
    ));

  it("waits below a level the same way", () =>
    run(
      Effect.gen(function* () {
        const { fake, rig, bot } = yield* setUp(price(44_500), {
          url: PRICES,
          number_at: "bitcoin.usd",
          below: 40_000,
        });
        const asked = rig.brain.inputs.length;
        fake.state.reading = price(39_900);
        rig.brain.script(say("BTC is under 40,000."));
        yield* tick(bot, 15);
        expect(rig.brain.inputs).toHaveLength(asked + 1);
      }),
    ));

  it("refuses a level already passed, a source with no such number, and half a condition", () =>
    run(
      Effect.gen(function* () {
        for (const [reading, args] of [
          [price(50_500), level],
          [price("n/a"), level],
          [items("a"), level],
          [price(44_500), { url: PRICES, number_at: "bitcoin.usd" }],
          [price(44_500), { url: PRICES, above: 50_000 }],
          [price(44_500), { ...level, below: 40_000 }],
        ] as const) {
          const { rig, results } = yield* setUp(reading, args);
          expect(results[0], JSON.stringify(args)).toMatchObject({ failed: expect.any(String) });
          expect(yield* rig.store.events(OWNER, { kind: "watch" })).toHaveLength(0);
        }
      }),
    ));
});

describe("it waits to be called from outside", () => {
  const ADDRESS = "https://folio.example/api/assistant-inbox/secret-token";
  const makeInbox = () => {
    const state = { opened: [] as Array<string>, closed: [] as Array<string> };
    return {
      state,
      inbox: {
        open: (id: string) =>
          Effect.sync(() => {
            state.opened.push(id);
            return { url: ADDRESS };
          }),
        close: (id: string) =>
          Effect.sync(() => {
            state.closed.push(id);
          }),
      },
    };
  };
  const call = (bot: Bot, id: string, text: string) =>
    Effect.andThen(
      bot.receive({ id, kind: WATCH_CALL, provenance: "outside", payload: { watch: "w1", text } }),
      bot.drain,
    );
  const setUpCalls = (args: Record<string, unknown> = {}, limits: { burstLimit?: number } = {}) =>
    Effect.gen(function* () {
      const door = makeInbox();
      const rig = makeRig([
        watch({ source: makeSource(items()).source, inbox: door.inbox, ...limits }),
      ]);
      const bot = yield* rig.boot();
      yield* bot.drain;
      const results: Array<unknown> = [];
      rig.brain.script(calls(results, WAIT_FOR_CALLS, { note: "tell the user", ...args }));
      yield* ask(bot, "m1");
      return { door, rig, bot, results };
    });

  it("gives an address once, keeps none of it, and wakes the brain with what was sent", () =>
    run(
      Effect.gen(function* () {
        const { door, rig, bot, results } = yield* setUpCalls();
        expect(results[0]).toMatchObject({ id: "w1", address: ADDRESS });
        expect(door.state.opened).toEqual(["w1"]);
        expect(JSON.stringify(yield* rig.store.docs(OWNER, "watches"))).not.toContain(
          "secret-token",
        );
        rig.brain.script(say("A large transfer just left."));
        yield* call(bot, "c1", "transfer 500 ETH out");
        const input = rig.brain.inputs.at(-1);
        expect(input?.trigger.provenance).toBe("outside");
        expect(input?.trigger.instruction).toContain("transfer 500 ETH out");
        expect(input?.tools.map((tool) => tool.name)).not.toContain(WAIT_FOR_CALLS);
        expect(rig.transport.delivered()).toMatchObject([{ text: "A large transfer just left." }]);
      }),
    ));

  it("drops a call with none of its terms, or for a watch that is gone, without the brain", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* setUpCalls({ only_containing: ["transfer"] });
        const asked = rig.brain.inputs.length;
        yield* call(bot, "c1", "price update");
        yield* bot.receive({
          id: "c2",
          kind: WATCH_CALL,
          provenance: "outside",
          payload: { watch: "w9", text: "transfer" },
        });
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(asked);
        expect(yield* rig.store.events(OWNER, { kind: WATCH_CALL })).toHaveLength(0);
      }),
    ));

  it("pauses when called more often than the burst limit, then drops what comes", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* setUpCalls({}, { burstLimit: 2 });
        for (const id of ["c1", "c2", "c3"]) {
          yield* TestClock.adjust(MINUTE);
          yield* call(bot, id, `alert ${id}`);
        }
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain("PAUSED");
        const asked = rig.brain.inputs.length;
        yield* call(bot, "c4", "alert c4");
        expect(rig.brain.inputs).toHaveLength(asked);
      }),
    ));

  it("closes the address when the watch is stopped", () =>
    run(
      Effect.gen(function* () {
        const { door, rig, bot } = yield* setUpCalls();
        rig.brain.script(calls([], STOP_WATCHING, { id: "w1" }));
        yield* ask(bot, "m2");
        expect(door.state.closed).toEqual(["w1"]);
      }),
    ));

  it("is not offered where the host has no address to be called at", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([watch({ source: makeSource(items()).source })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1");
        expect(rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name)).not.toContain(
          WAIT_FOR_CALLS,
        );
      }),
    ));
});
