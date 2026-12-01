import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_LEASE_MS, JOB_MAX_RETRIES, jobRetryDelayMs } from "@/lib/server/jobs/constants";
import type { JobMessage } from "@/lib/server/jobs/consume";
import { type JobHandlers, runOneDueJob } from "@/lib/server/jobs/runner";
import { databaseJobStore } from "@/lib/server/jobs/store";
import { clearJobs } from "./_kit/ledger";

// One runner step against the real `jobs` table: claim order, the retry schedule, burial, and what a
// lease that ran out means. Only the clock is fake (and only `Date`: the database needs real timers).

const T0 = 1_800_000_000_000;
const setNow = (t: number) => vi.setSystemTime(t);
const advance = (ms: number) => setNow(Date.now() + ms);
const store = databaseJobStore();

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow(T0);
  await clearJobs();
});

afterEach(() => {
  vi.useRealTimers();
});

const add = (body: unknown, delayMs = 0) =>
  store.add([{ body: JSON.stringify(body), runAt: Date.now() + delayMs }]);

const recording = (act: (m: JobMessage) => void | Promise<void>) => {
  const seen: JobMessage[] = [];
  const abandoned: { message: Omit<JobMessage, "ack" | "retry">; reason: string }[] = [];
  const handlers: JobHandlers = {
    consume: async (m) => {
      seen.push(m);
      await act(m);
    },
    abandon: async (message, reason) => {
      abandoned.push({ message, reason });
    },
  };
  return { seen, abandoned, handlers };
};

describe("queueing and claiming", () => {
  it("due ones run first; ties in arrival order; not-yet-due ones are not claimed", async () => {
    await add({ n: "later" }, 5_000);
    await add({ n: "first" });
    await add({ n: "second" });
    const { seen, handlers } = recording((m) => m.ack());

    await runOneDueJob(store, handlers);
    await runOneDueJob(store, handlers);
    const idle = await runOneDueJob(store, handlers);

    expect(seen.map((m) => m.body)).toEqual([{ n: "first" }, { n: "second" }]);
    expect(idle.ran).toBeNull();
    expect(await store.nextRunAt()).toBe(T0 + 5_000);

    setNow(T0 + 5_000);
    await runOneDueJob(store, handlers);
    expect(seen.at(-1)?.body).toEqual({ n: "later" });
    expect(await store.nextRunAt()).toBeNull();
    expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
  });

  it("undecodable message body: handed to the consumer as is (its decodeJob rejects and acks)", async () => {
    await store.add([{ body: "{not json", runAt: Date.now() }]);
    const { seen, handlers } = recording((m) => m.ack());
    await runOneDueJob(store, handlers);
    expect(seen[0]?.body).toBe("{not json");
  });
});

describe("retry: exponential backoff, buried once attempts run out", () => {
  it("each failure schedules the next at 30s, 60s, 120s; last failure: buried, no longer claimed", async () => {
    await add({ kind: "x" });
    const { seen, abandoned, handlers } = recording((m) => m.retry());

    for (let attempt = 1; attempt <= JOB_MAX_RETRIES; attempt++) {
      const { ran } = await runOneDueJob(store, handlers);
      expect(ran).toMatchObject({ attempts: attempt, outcome: "retry" });
      expect(await store.nextRunAt()).toBe(Date.now() + jobRetryDelayMs(attempt));
      setNow((await store.nextRunAt()) ?? Date.now());
    }
    const last = await runOneDueJob(store, handlers);
    expect(last.ran).toMatchObject({ attempts: JOB_MAX_RETRIES + 1, outcome: "buried" });

    expect(seen.map((m) => m.attempts)).toEqual([1, 2, 3, 4]);
    expect(abandoned).toEqual([]);
    expect(await store.counts()).toEqual({ pending: 0, dead: 1 });
    expect(await store.nextRunAt()).toBeNull();
    advance(60 * 60_000);
    expect((await runOneDueJob(store, handlers)).ran).toBeNull();
  });

  it("backoff counts from **the moment the failure is recorded**, not from when the job was claimed", async () => {
    await add({ kind: "slow" });
    const { handlers } = recording((m) => {
      advance(80_000);
      m.retry();
    });
    await runOneDueJob(store, handlers);
    expect(await store.nextRunAt()).toBe(T0 + 80_000 + jobRetryDelayMs(1));
  });

  it("consumer throws / states nothing: both count as failure, never silently dropped", async () => {
    await add({ n: "throws" });
    await add({ n: "silent" });
    const throws: JobHandlers = {
      consume: async () => {
        throw new Error("boom");
      },
      abandon: async () => {},
    };
    const silent: JobHandlers = { consume: async () => {}, abandon: async () => {} };

    expect((await runOneDueJob(store, throws)).ran?.outcome).toBe("retry");
    expect((await runOneDueJob(store, silent)).ran?.outcome).toBe("retry");
    expect(await store.counts()).toEqual({ pending: 2, dead: 0 });
  });

  it("the first verdict stands: a retry after an ack does not bring the job back", async () => {
    await add({ n: "both" });
    const { handlers } = recording((m) => {
      m.ack();
      m.retry();
    });
    expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("done");
    expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
  });

  it("buried jobs are purged after a retention period", async () => {
    await add({ kind: "doomed" });
    const { handlers } = recording((m) => m.retry());
    for (let i = 0; i <= JOB_MAX_RETRIES; i++) {
      await runOneDueJob(store, handlers);
      setNow((await store.nextRunAt()) ?? Date.now());
    }
    expect((await store.counts()).dead).toBe(1);
    await store.pruneDead(Date.now());
    expect((await store.counts()).dead).toBe(1);
    await store.pruneDead(Date.now() + 1);
    expect((await store.counts()).dead).toBe(0);
  });
});

describe("lease: the process dies mid-run", () => {
  it("a claimed job is not reclaimed within its lease; after the lease it runs again, and that attempt counts", async () => {
    await add({ kind: "crashes" });
    expect((await store.claimNext(Date.now(), JOB_LEASE_MS))?.attempts).toBe(1);

    const { seen, handlers } = recording((m) => m.ack());
    advance(JOB_LEASE_MS - 1);
    expect((await runOneDueJob(store, handlers)).ran).toBeNull();

    advance(1);
    await runOneDueJob(store, handlers);
    expect(seen.map((m) => m.attempts)).toEqual([2]);
  });

  it("a job that kills the process every time: the last attempt also never finished, so next claim it does not run, and is buried after cleanup", async () => {
    await add({ kind: "poison" });
    for (let i = 0; i <= JOB_MAX_RETRIES; i++) {
      expect(await store.claimNext(Date.now(), JOB_LEASE_MS)).not.toBeNull();
      advance(JOB_LEASE_MS);
    }
    const { seen, abandoned, handlers } = recording((m) => m.ack());
    const { ran } = await runOneDueJob(store, handlers);

    expect(ran?.outcome).toBe("buried");
    expect(seen).toEqual([]);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]?.message.body).toEqual({ kind: "poison" });
    expect(await store.counts()).toEqual({ pending: 0, dead: 1 });
  });

  it("buried even if the cleanup itself throws: burying is the loss cut", async () => {
    await add({ kind: "poison" });
    for (let i = 0; i <= JOB_MAX_RETRIES; i++) {
      await store.claimNext(Date.now(), JOB_LEASE_MS);
      advance(JOB_LEASE_MS);
    }
    const handlers: JobHandlers = {
      consume: async () => {},
      abandon: async () => {
        throw new Error("give-up exploded");
      },
    };
    const { ran } = await runOneDueJob(store, handlers);
    expect(ran?.outcome).toBe("buried");
    expect(ran?.abandonError).toBe("give-up exploded");
    expect((await store.counts()).dead).toBe(1);
  });
});

describe("interrupted by the signal", () => {
  it("a run cut off before it settled writes nothing: the row stays claimed, as after a crash", async () => {
    await add({ kind: "long" });
    const controller = new AbortController();
    const handlers: JobHandlers = {
      consume: async () => {
        controller.abort("lease expired");
        throw new Error("interrupted");
      },
      abandon: async () => {},
    };
    const { ran } = await runOneDueJob(store, handlers, controller.signal);

    expect(ran).toMatchObject({ attempts: 1, outcome: "interrupted" });
    expect(await store.nextRunAt()).toBe(T0 + JOB_LEASE_MS);
    advance(JOB_LEASE_MS);
    expect((await store.claimNext(Date.now(), JOB_LEASE_MS))?.attempts).toBe(2);
  });

  it("a verdict given before the signal still counts", async () => {
    await add({ kind: "just-made-it" });
    const controller = new AbortController();
    const handlers: JobHandlers = {
      consume: async (m) => {
        m.ack();
        controller.abort("shutdown");
      },
      abandon: async () => {},
    };
    expect((await runOneDueJob(store, handlers, controller.signal)).ran?.outcome).toBe("done");
    expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
  });
});
