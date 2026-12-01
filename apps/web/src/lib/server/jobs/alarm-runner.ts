import { getLogger } from "@logtape/logtape";
import { configureLogging } from "@/lib/server/entry/log";
import { runAtEdge } from "@/lib/server/runtime";
import { DEAD_JOB_RETENTION_MS, RUNNER_STALL_MS } from "./constants";
import { abandonMessage, consumeMessage } from "./consume";
import type { Enqueued } from "./queue";
import { alarmToSet, errorText, isStalled, runOneDueJob } from "./runner";
import { createJobStore, type SqlLike } from "./store";

// Job runner: stores jobs in its own SQLite and runs one per alarm. Cron and server fns only
// enqueue or poke. Results land in the app database idempotently, so a double run is harmless.
// One instance for all users.
const log = getLogger(["folio", "jobs", "runner"]);

/** The host's single wake-up timer. `get` may be null while an alarm is running. */
export interface RunnerAlarm {
  get(): Promise<number | null>;
  set(at: number): Promise<void>;
}

export interface AlarmRunner {
  enqueue(jobs: readonly Enqueued[]): Promise<void>;
  poke(): Promise<void>;
  alarm(): Promise<void>;
}

export function createAlarmRunner(sql: SqlLike, alarm: RunnerAlarm): AlarmRunner {
  const store = createJobStore(sql);

  /** Keeps the alarm no later than the earliest job; records the time only when it changes. */
  const arm = async ({ force = false }: { force?: boolean } = {}): Promise<void> => {
    const due = store.nextRunAt();
    if (due === null) return;
    const current = force ? null : await alarm.get();
    const at = alarmToSet({ due, current, now: Date.now() });
    if (at === null) return;
    await alarm.set(at);
    store.noteAlarm(at);
  };

  return {
    enqueue: async (jobs) => {
      const now = Date.now();
      store.add(
        jobs.map((j) => ({
          body: JSON.stringify(j.job),
          runAt: now + (j.delaySeconds ?? 0) * 1000,
        })),
      );
      await arm();
    },

    // Called on every cron. `alarm.get()` alone can't detect a broken alarm chain (it is null while
    // running), so compare against our own recorded alarm time and force re-arm when overdue.
    // Also prunes dead jobs here, hourly is enough.
    poke: async () => {
      await configureLogging();
      const now = Date.now();
      store.pruneDead(now - DEAD_JOB_RETENTION_MS);
      const due = store.nextRunAt();
      const stalled = isStalled({
        due,
        armedAt: store.alarmAt(),
        now,
        stallMs: RUNNER_STALL_MS,
      });
      if (stalled) {
        log.warn("job runner looks stalled, re-arming", {
          ...store.counts(),
          overdueMs: now - (due ?? now),
        });
      }
      await arm({ force: stalled });
    },

    // Runs one due job, then re-arms. Always returns normally: retries are scheduled by us.
    alarm: async () => {
      try {
        await configureLogging();
        const { ran } = await runOneDueJob(store, {
          consume: (message) => runAtEdge(consumeMessage(message)),
          abandon: (message, reason) => runAtEdge(abandonMessage(message, reason)),
        });
        // The consumer already logged the burial; only a failed give-up step is left to report.
        if (ran?.abandonError) log.error("job give-up could not run", { ...ran });
      } catch (err) {
        // Only store SQL or logging setup can throw here; consumer errors are caught upstream.
        log.error("job runner step threw", { error: errorText(err) });
      }
      try {
        await arm();
      } catch (err) {
        // The next cron poke detects the missed alarm and re-arms.
        log.error("job runner could not re-arm", { error: errorText(err) });
      }
    },
  };
}
