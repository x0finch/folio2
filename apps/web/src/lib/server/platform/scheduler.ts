import { getLogger } from "@logtape/logtape";
import { cronOf, lastTickAt, nextTickAt, type ScheduleTiming } from "@/lib/server/schedules/ticks";

// One timer per schedule, with the last finished tick kept in the database.
//   - A tick is recorded only after its run succeeded. A failed run is retried with backoff until
//     it succeeds or the next tick replaces it; the runs only enqueue idempotent jobs, so a repeat
//     is harmless.
//   - Ticks that fell while the process was down collapse into one catch-up run at start.
//   - A schedule the database has never seen runs once at start: a new deployment gets its
//     reference data without waiting up to a day.
const log = getLogger(["folio", "schedules"]);

/** Node clamps longer timers to 1 ms; a day is the longest wait here anyway. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** First retry after a failed run; doubles with each further failure. */
const RETRY_BASE_MS = 60_000;
/** Well inside an hour, so even an hourly run gets several tries before its next tick. */
const RETRY_MAX_MS = 10 * 60_000;

const retryDelayMs = (failures: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);

export interface TickLedger {
  lastTick(schedule: string): Promise<number | null>;
  /** False when the stored tick was already at or past `tick`. */
  advance(schedule: string, tick: number): Promise<boolean>;
}

export interface Scheduler {
  /** Catches up on missed ticks, then arms the timers. */
  start(): Promise<void>;
  /** Clears the timers and waits for a run in flight. */
  stop(): Promise<void>;
}

export function createScheduler<S extends ScheduleTiming>(
  schedules: readonly S[],
  ledger: TickLedger,
  run: (schedule: S) => Promise<void>,
): Scheduler {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failures = new Map<string, number>();
  const inFlight = new Set<Promise<void>>();
  let stopped = false;

  const check = async (schedule: S): Promise<void> => {
    const tick = lastTickAt(schedule, Date.now());
    const last = await ledger.lastTick(schedule.name);
    if (last !== null && tick <= last) return;
    await run(schedule);
    await ledger.advance(schedule.name, tick);
  };

  const arm = (schedule: S, wait: number): void => {
    if (stopped) return;
    timers.set(
      schedule.name,
      setTimeout(() => void fire(schedule), Math.min(wait, MAX_TIMER_MS)),
    );
  };

  // Never rejects: a failure is logged here and retried, never sooner than backoff allows and never
  // later than the next tick, which runs anyway.
  const fire = (schedule: S): Promise<void> => {
    const done: Promise<void> = check(schedule)
      .then(
        (): number | undefined => {
          failures.delete(schedule.name);
          return undefined;
        },
        (err: unknown) => {
          const failed = (failures.get(schedule.name) ?? 0) + 1;
          failures.set(schedule.name, failed);
          const retryInMs = retryDelayMs(failed);
          log.error("scheduled run failed, will retry", {
            schedule: schedule.name,
            cron: cronOf(schedule),
            failures: failed,
            retryInMs,
            error: err instanceof Error ? err.message : String(err),
            code: (err as { code?: string })?.code,
          });
          return retryInMs;
        },
      )
      .then((retryInMs) => {
        const untilNextTick = nextTickAt(schedule, Date.now()) - Date.now();
        arm(schedule, Math.min(retryInMs ?? untilNextTick, untilNextTick));
      })
      .finally(() => {
        inFlight.delete(done);
      });
    inFlight.add(done);
    return done;
  };

  return {
    start: async () => {
      await Promise.all(schedules.map(fire));
    },
    stop: async () => {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all(inFlight);
    },
  };
}
