import { getLogger } from "@logtape/logtape";
import { JOB_LEASE_MS, WORKER_IDLE_POLL_MS } from "./constants";
import { errorText, type JobHandlers, runOneDueJob } from "./runner";
import type { JobStore } from "./store";

// The job worker: one loop, one job at a time. Results land in the app database idempotently, so a
// double run is harmless. It sleeps until the earliest job is due, a `wake()`, or the idle poll,
// whichever comes first; the poll is what recovers from a missed wake or a database outage.
const log = getLogger(["folio", "jobs", "worker"]);

export interface JobWorker {
  start(): void;
  /** The ledger changed (or may have): look now instead of at the next timer. */
  wake(): void;
  /**
   * Stops claiming. A running job gets `graceMs` to finish; past that it is interrupted and its
   * claim released, so the next start runs it again without a spent attempt.
   */
  stop(graceMs: number): Promise<void>;
}

const SHUTDOWN = "shutdown";
const LEASE_EXPIRED = "lease expired";

export function createJobWorker(store: JobStore, handlers: JobHandlers): JobWorker {
  let stopping = false;
  let loop: Promise<void> | undefined;
  let running: AbortController | undefined;
  let interruptSleep: (() => void) | undefined;

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        interruptSleep = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      interruptSleep = done;
    });

  /** Runs one due job; true when there was one. */
  const step = async (): Promise<boolean> => {
    const controller = new AbortController();
    running = controller;
    // Nothing else bounds a job on a long-lived process: past its lease it is cut off and left
    // claimed, which the next claim reads as an attempt that never finished.
    const lease = setTimeout(() => controller.abort(LEASE_EXPIRED), JOB_LEASE_MS);
    try {
      const { ran } = await runOneDueJob(store, handlers, controller.signal);
      if (!ran) return false;
      // The consumer already logged the burial; only a failed give-up step is left to report.
      if (ran.abandonError) log.error("job give-up could not run", { ...ran });
      if (ran.outcome === "interrupted") {
        if (controller.signal.reason === SHUTDOWN) await store.release(ran.id, Date.now());
        log.warn("job interrupted", { ...ran, reason: String(controller.signal.reason) });
      }
      return true;
    } finally {
      clearTimeout(lease);
      running = undefined;
    }
  };

  const untilNextJob = async (): Promise<number> => {
    const due = await store.nextRunAt();
    return due === null
      ? WORKER_IDLE_POLL_MS
      : Math.min(Math.max(due - Date.now(), 0), WORKER_IDLE_POLL_MS);
  };

  const run = async (): Promise<void> => {
    while (!stopping) {
      let wait = WORKER_IDLE_POLL_MS;
      try {
        if (await step()) continue;
        wait = await untilNextJob();
      } catch (err) {
        // Only the ledger can throw here (consumer errors are settled by the runner): the database is unreachable.
        log.error("job worker step threw", { error: errorText(err) });
      }
      if (!stopping) await sleep(wait);
    }
  };

  return {
    start: () => {
      loop ??= run();
    },
    wake: () => interruptSleep?.(),
    stop: async (graceMs) => {
      stopping = true;
      interruptSleep?.();
      const cutOff = setTimeout(() => running?.abort(SHUTDOWN), graceMs);
      try {
        await loop;
      } finally {
        clearTimeout(cutOff);
      }
    },
  };
}
