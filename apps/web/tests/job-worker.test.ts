import type { NewJob } from "@folio/db";
import { Effect, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JOB_DEFAULT_MAX_ATTEMPTS,
  JOB_DEFAULT_TIMEOUT_MS,
  WORKER_IDLE_POLL_MS,
  WORKER_SHUTDOWN_GRACE_MS,
} from "@/lib/server/jobs/constants";
import type { BoundJob } from "@/lib/server/jobs/define";
import type { JobHandlers } from "@/lib/server/jobs/runner";
import type { JobStore } from "@/lib/server/jobs/store";
import { createJobWorker, type JobWorker } from "@/lib/server/jobs/worker";

// The worker loop on fake timers and an in-memory ledger: when it looks, that it runs one job at a
// time, and what stopping does to a job in flight. The ledger's SQL has its own tests
// (packages/db/tests/jobs.test.ts, tests/server/job-runner.test.ts).

const T0 = 1_800_000_000_000;

interface Row {
  id: number;
  body: string;
  attempts: number;
  runAt: number;
  deadAt: number | null;
}

const memoryStore = () => {
  const rows: Row[] = [];
  let nextId = 1;
  let failing = false;
  const guard = () => {
    if (failing) throw new Error("database unreachable");
  };
  const live = () => rows.filter((r) => r.deadAt === null);
  const find = (id: number) => rows.find((r) => r.id === id);
  const store: JobStore = {
    add: async (jobs: readonly NewJob[]) => {
      guard();
      for (const job of jobs) {
        rows.push({ id: nextId++, body: job.body, runAt: job.runAt, attempts: 0, deadAt: null });
      }
    },
    extendLease: async (id, until) => {
      const row = find(id);
      if (row) row.runAt = until;
    },
    claimNext: async (now, leaseMs) => {
      guard();
      const next = live()
        .filter((r) => r.runAt <= now)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!next) return null;
      next.attempts += 1;
      next.runAt = now + leaseMs;
      return { id: next.id, body: next.body, attempts: next.attempts };
    },
    done: async (id) => {
      rows.splice(
        rows.findIndex((r) => r.id === id),
        1,
      );
    },
    retryAt: async (id, runAt) => {
      const row = find(id);
      if (row) row.runAt = runAt;
    },
    bury: async (id, now) => {
      const row = find(id);
      if (row) row.deadAt = now;
    },
    release: async (id, now) => {
      const row = find(id);
      if (!row) return;
      row.runAt = now;
      row.attempts -= 1;
    },
    nextRunAt: async () => {
      guard();
      const due = live().map((r) => r.runAt);
      return due.length === 0 ? null : Math.min(...due);
    },
    pruneDead: async () => {},
    counts: async () => ({ pending: live().length, dead: rows.length - live().length }),
  };
  return {
    store,
    rows,
    fail: (on: boolean) => {
      failing = on;
    },
  };
};

const enqueue = (store: JobStore, name: string, delayMs = 0) =>
  store.add([{ body: JSON.stringify(name), runAt: Date.now() + delayMs }]);

/** Binds each body (a job name) to `work`; runs go through Effect like production's. */
const handlersFor = (
  work: (name: string) => Effect.Effect<void, Error>,
  onExecute: (name: string, signal: AbortSignal | undefined) => void = () => {},
): JobHandlers => {
  let current = "";
  return {
    resolve: (stored) => {
      const name = JSON.parse(stored) as string;
      current = name;
      const job: BoundJob = {
        kind: "test",
        maxAttempts: JOB_DEFAULT_MAX_ATTEMPTS,
        timeoutMs: JOB_DEFAULT_TIMEOUT_MS,
        run: Effect.suspend(() => work(name)),
        giveUp: () => Effect.void,
      };
      return Result.succeed(job);
    },
    execute: (effect, signal) => {
      onExecute(current, signal);
      return Effect.runPromise(effect, { signal });
    },
  };
};

/** Jobs that finish only when the test says so. */
const controlled = () => {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const signals = new Map<string, AbortSignal>();
  let concurrent = 0;
  let maxConcurrent = 0;
  const handlers = handlersFor(
    (name) =>
      Effect.callback<void>((resume) => {
        started.push(name);
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        finish.set(name, () => {
          concurrent -= 1;
          resume(Effect.void);
        });
        return Effect.sync(() => {
          concurrent -= 1;
        });
      }),
    (name, signal) => {
      if (signal) signals.set(name, signal);
    },
  );
  return { started, finish, signals, handlers, maxConcurrent: () => maxConcurrent };
};

const instant = () => {
  const ran: string[] = [];
  const handlers = handlersFor((name) => Effect.sync(() => void ran.push(name)));
  return { ran, handlers };
};

let worker: JobWorker | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  const stopped = worker?.stop(0);
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
  worker = undefined;
  vi.useRealTimers();
});

describe("job worker", () => {
  it("runs what is due at start, in order, then idles", async () => {
    const { store } = memoryStore();
    await enqueue(store, "a");
    await enqueue(store, "b");
    const { ran, handlers } = instant();
    worker = createJobWorker(store, handlers);

    worker.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(ran).toEqual(["a", "b"]);
    expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
  });

  it("one job at a time: the second starts only after the first has settled", async () => {
    const { store } = memoryStore();
    await enqueue(store, "first");
    await enqueue(store, "second");
    const jobs = controlled();
    worker = createJobWorker(store, jobs.handlers);

    worker.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(jobs.started).toEqual(["first"]);

    jobs.finish.get("first")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.started).toEqual(["first", "second"]);
    jobs.finish.get("second")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.maxConcurrent()).toBe(1);
  });

  it("sleeps until the earliest job is due, not until the idle poll", async () => {
    const { store } = memoryStore();
    await enqueue(store, "soon", 5_000);
    const { ran, handlers } = instant();
    worker = createJobWorker(store, handlers);

    worker.start();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ran).toEqual(["soon"]);
  });

  it("wake: a job added while idle runs at once", async () => {
    const { store } = memoryStore();
    const { ran, handlers } = instant();
    worker = createJobWorker(store, handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(1_000);

    await enqueue(store, "new");
    worker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual(["new"]);
  });

  it("without a wake, the idle poll still finds the job", async () => {
    const { store } = memoryStore();
    const { ran, handlers } = instant();
    worker = createJobWorker(store, handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(1);

    await enqueue(store, "unannounced");
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_POLL_MS - 2);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(ran).toEqual(["unannounced"]);
  });

  it("the database going away does not end the loop: it retries at the poll and carries on", async () => {
    const { store, fail } = memoryStore();
    const { ran, handlers } = instant();
    fail(true);
    worker = createJobWorker(store, handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_POLL_MS * 2);

    fail(false);
    await enqueue(store, "after-outage");
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_POLL_MS);
    expect(ran).toEqual(["after-outage"]);
  });

  it("a job past its lease is cut off and left claimed; the worker moves on", async () => {
    const { store, rows } = memoryStore();
    await enqueue(store, "hangs");
    const jobs = controlled();
    worker = createJobWorker(store, jobs.handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(JOB_DEFAULT_TIMEOUT_MS - 1);
    const firstRun = jobs.signals.get("hangs");
    expect(firstRun?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(firstRun?.aborted).toBe(true);
    expect(firstRun?.reason).toBe("lease expired");
    // Nothing was written for the first run, so the attempt stays counted, as after a crash; with
    // its lease over, the loop claims the job again as attempt 2.
    expect(jobs.started).toEqual(["hangs", "hangs"]);
    expect(rows[0]).toMatchObject({ attempts: 2, deadAt: null });
  });
});

describe("stopping", () => {
  it("idle: stops at once and claims nothing more", async () => {
    const { store } = memoryStore();
    const { ran, handlers } = instant();
    worker = createJobWorker(store, handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(1);

    await worker.stop(WORKER_SHUTDOWN_GRACE_MS);
    await enqueue(store, "too-late");
    worker.wake();
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_POLL_MS * 2);
    expect(ran).toEqual([]);
  });

  it("a running job gets the grace period to finish; the next one is not started", async () => {
    const { store } = memoryStore();
    await enqueue(store, "running");
    await enqueue(store, "waiting");
    const jobs = controlled();
    worker = createJobWorker(store, jobs.handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(1);

    let stopped = false;
    const stopping = worker.stop(WORKER_SHUTDOWN_GRACE_MS).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(WORKER_SHUTDOWN_GRACE_MS - 1);
    expect(stopped).toBe(false);

    jobs.finish.get("running")?.();
    await stopping;
    expect(jobs.started).toEqual(["running"]);
    expect(jobs.signals.get("running")?.aborted).toBe(false);
    expect(await store.counts()).toEqual({ pending: 1, dead: 0 });
  });

  it("a job still running after the grace period is interrupted and released: due now, attempt not spent", async () => {
    const { store, rows } = memoryStore();
    await enqueue(store, "slow");
    const jobs = controlled();
    worker = createJobWorker(store, jobs.handlers);
    worker.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(rows[0]?.attempts).toBe(1);

    const stopping = worker.stop(WORKER_SHUTDOWN_GRACE_MS);
    await vi.advanceTimersByTimeAsync(WORKER_SHUTDOWN_GRACE_MS);
    await stopping;

    expect(jobs.signals.get("slow")?.reason).toBe("shutdown");
    expect(rows[0]).toMatchObject({ attempts: 0, runAt: Date.now(), deadAt: null });
  });
});
