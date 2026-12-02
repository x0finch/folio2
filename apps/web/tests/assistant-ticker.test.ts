import { configure, type LogRecord } from "@logtape/logtape";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  superviseTicker,
  TICKER_RESTART_BASE_MS,
  TICKER_RESTART_MAX_MS,
} from "@/lib/server/platform/assistant";

// The host's ticker only catches typed errors; a defect must not stop every user's assistant until
// the next deploy. Each death is logged with its cause and the ticker restarts after a capped backoff;
// shutdown (interruption) ends it for good.

const captured: LogRecord[] = [];

beforeEach(async () => {
  captured.length = 0;
  await configure({
    reset: true,
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [{ category: ["folio"], sinks: ["capture"], lowestLevel: "debug" }],
  });
});

/** A ticker that dies with a defect on its first `deaths` starts, then runs forever. */
const dyingTicker = (deaths: number) => {
  const state = { starts: 0 };
  const ticker = Effect.suspend(() => {
    state.starts += 1;
    return state.starts <= deaths ? Effect.die(new Error("bot kernel bug")) : Effect.never;
  });
  return { state, ticker };
};

const withTestClock = <A>(effect: Effect.Effect<A>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

describe("superviseTicker", () => {
  it("a defect is logged with its cause, then the ticker restarts after a doubling backoff", async () => {
    const { state, ticker } = dyingTicker(2);
    await withTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(superviseTicker(ticker));
        yield* Effect.yieldNow;
        expect(state.starts).toBe(1);
        yield* TestClock.adjust(TICKER_RESTART_BASE_MS - 1);
        expect(state.starts).toBe(1);
        yield* TestClock.adjust(1);
        expect(state.starts).toBe(2);
        yield* TestClock.adjust(2 * TICKER_RESTART_BASE_MS);
        expect(state.starts).toBe(3);
        yield* TestClock.adjust(TICKER_RESTART_MAX_MS * 10);
        expect(state.starts).toBe(3);
        yield* Fiber.interrupt(fiber);
      }),
    );
    const deaths = captured.filter((record) => record.level === "error");
    expect(deaths).toHaveLength(2);
    expect(deaths[0]?.category).toEqual(["folio", "assistant"]);
    expect(String(deaths[0]?.properties.cause)).toContain("bot kernel bug");
  });

  it("the wait between restarts never exceeds the cap", async () => {
    const { state, ticker } = dyingTicker(Number.POSITIVE_INFINITY);
    await withTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(superviseTicker(ticker));
        // Long past the point where doubling would exceed the cap.
        yield* TestClock.adjust(TICKER_RESTART_MAX_MS * 5);
        const before = state.starts;
        yield* TestClock.adjust(TICKER_RESTART_MAX_MS);
        expect(state.starts).toBe(before + 1);
        yield* Fiber.interrupt(fiber);
      }),
    );
  });

  it("interruption (shutdown) stops it without a restart or an error log", async () => {
    const { state, ticker } = dyingTicker(0);
    await withTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(superviseTicker(ticker));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust(TICKER_RESTART_MAX_MS * 10);
      }),
    );
    expect(state.starts).toBe(1);
    expect(captured.filter((record) => record.level === "error")).toEqual([]);
  });
});
