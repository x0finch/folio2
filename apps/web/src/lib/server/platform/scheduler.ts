import { getLogger } from "@logtape/logtape";
import { cronOf, lastTickAt, nextTickAt, type Schedule } from "@/lib/server/entry/schedules";

// The in-process replacement for platform cron triggers: one timer per schedule, with the last
// finished tick kept in the database.
//   - A tick is recorded only after its run succeeded, so a failed or interrupted one is run again
//     (at the next check); the runs only enqueue idempotent jobs, so a repeat is harmless.
//   - Ticks that fell while the process was down collapse into one catch-up run at start.
//   - A schedule the database has never seen runs once at start: a new deployment gets its
//     reference data without waiting up to a day.
const log = getLogger(["folio", "cron"]);

/** Node clamps longer timers to 1 ms; a day is the longest wait here anyway. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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

export function createScheduler(
  schedules: readonly Schedule[],
  ledger: TickLedger,
  run: (schedule: Schedule, cron: string) => Promise<void>,
): Scheduler {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<Promise<void>>();
  let stopped = false;

  const check = async (schedule: Schedule): Promise<void> => {
    const tick = lastTickAt(schedule, Date.now());
    const last = await ledger.lastTick(schedule.name);
    if (last !== null && tick <= last) return;
    await run(schedule, cronOf(schedule));
    await ledger.advance(schedule.name, tick);
  };

  const arm = (schedule: Schedule): void => {
    if (stopped) return;
    const wait = Math.min(nextTickAt(schedule, Date.now()) - Date.now(), MAX_TIMER_MS);
    timers.set(
      schedule.name,
      setTimeout(() => void fire(schedule), wait),
    );
  };

  // Never rejects: a failed run is logged by `run` itself and retried at the next check.
  const fire = (schedule: Schedule): Promise<void> => {
    const done: Promise<void> = check(schedule)
      .catch((err: unknown) => {
        log.error("schedule check failed", {
          schedule: schedule.name,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        inFlight.delete(done);
        arm(schedule);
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
