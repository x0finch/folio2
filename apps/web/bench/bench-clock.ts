import { type Clock, Duration, Effect } from "effect";

// The bench's time. It stands still while the driver thinks, so a slow answer never trips the
// kernel's run timeout, and moves only when a command moves it: transcripts replay the same way.

const NANOS_PER_MILLI = 1_000_000n;

export interface BenchClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
  /** Effect's clock on bench time: a sleep ends only once the bench clock has passed it. */
  readonly effectClock: Clock.Clock;
  /** When the earliest sleep on bench time ends, if anything sleeps. */
  readonly nextWake: () => number | undefined;
  /** Gives `Date.now` back. */
  readonly restore: () => void;
}

/**
 * Points `Date.now` at bench time for the whole process: handlers, the store and the kernel read
 * the time through it (Effect's default clock included), so every part agrees on "now".
 */
export const installBenchClock = (startAt: number): BenchClock => {
  let now = startAt;
  const sleepers = new Set<{ readonly until: number; readonly wake: () => void }>();
  const realNow = Date.now;
  Date.now = () => now;

  const nanos = () => BigInt(now) * NANOS_PER_MILLI;
  const effectClock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const until = now + Duration.toMillis(duration);
        if (until <= now) {
          resume(Effect.void);
          return;
        }
        const sleeper = { until, wake: () => resume(Effect.void) };
        sleepers.add(sleeper);
        return Effect.sync(() => {
          sleepers.delete(sleeper);
        });
      }),
  };

  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
      for (const sleeper of [...sleepers]) {
        if (sleeper.until > now) continue;
        sleepers.delete(sleeper);
        sleeper.wake();
      }
    },
    effectClock,
    nextWake: () =>
      sleepers.size === 0 ? undefined : Math.min(...[...sleepers].map((sleeper) => sleeper.until)),
    restore: () => {
      Date.now = realNow;
    },
  };
};
