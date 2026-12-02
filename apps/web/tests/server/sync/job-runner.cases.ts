import { Effect, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_DEFAULT_MAX_ATTEMPTS, JOB_DEFAULT_TIMEOUT_MS } from "@/lib/server/jobs/constants";
import type { BoundJob } from "@/lib/server/jobs/define";
import { type JobHandlers, runOneDueJob } from "@/lib/server/jobs/runner";
import { databaseJobStore } from "@/lib/server/jobs/store";
import { sql } from "../_kit/database";
import { clearJobs } from "../_kit/ledger";

describe("sync/job-runner", () => {
  // One runner step against the real `jobs` table: claim order, the retry schedule, burial, per-kind
  // limits, and what a lease that ran out means. Only the clock is fake (and only `Date`: the
  // database needs real timers). Bodies are `{ n, fail?, maxAttempts?, timeoutMs? }`, bound by a fake resolver.

  const T0 = 1_800_000_000_000;
  const setNow = (t: number) => vi.setSystemTime(t);
  const advance = (ms: number) => setNow(Date.now() + ms);
  const store = databaseJobStore();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setNow(T0);
    await clearJobs();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await clearJobs();
  });

  interface Body {
    readonly n: string;
    readonly maxAttempts?: number;
    readonly timeoutMs?: number;
  }

  const add = (body: Body | string, delayMs = 0) =>
    store.add([
      {
        body: typeof body === "string" ? body : JSON.stringify(body),
        runAt: Date.now() + delayMs,
      },
    ]);

  /** `act` is each run's work; give-ups are recorded, and fail when `giveUpFails`. */
  const recording = (
    act: (body: Body) => Effect.Effect<void, Error> = () => Effect.void,
    { giveUpFails = false } = {},
  ) => {
    const ran: string[] = [];
    const givenUp: { n: string; reason: string }[] = [];
    const handlers: JobHandlers = {
      resolve: (stored) => {
        const body = JSON.parse(stored) as Body;
        const job: BoundJob = {
          kind: "test",
          maxAttempts: body.maxAttempts ?? JOB_DEFAULT_MAX_ATTEMPTS,
          timeoutMs: body.timeoutMs ?? JOB_DEFAULT_TIMEOUT_MS,
          run: Effect.suspend(() => {
            ran.push(body.n);
            return act(body);
          }),
          giveUp: (reason) =>
            Effect.suspend(() => {
              givenUp.push({ n: body.n, reason });
              return giveUpFails ? Effect.fail(new Error("give-up exploded")) : Effect.void;
            }),
        };
        return Result.succeed(job);
      },
      execute: (effect, signal) => Effect.runPromise(effect, { signal }),
    };
    return { ran, givenUp, handlers };
  };

  const boom = () => Effect.fail(new Error("boom"));

  describe("queueing and claiming", () => {
    it("due ones run first; ties in arrival order; not-yet-due ones are not claimed", async () => {
      await add({ n: "later" }, 5_000);
      await add({ n: "first" });
      await add({ n: "second" });
      const { ran, handlers } = recording();

      await runOneDueJob(store, handlers);
      await runOneDueJob(store, handlers);
      const idle = await runOneDueJob(store, handlers);

      expect(ran).toEqual(["first", "second"]);
      expect(idle.ran).toBeNull();
      expect(await store.nextRunAt()).toBe(T0 + 5_000);

      setNow(T0 + 5_000);
      await runOneDueJob(store, handlers);
      expect(ran.at(-1)).toBe("later");
      expect(await store.nextRunAt()).toBeNull();
      expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
    });

    it("a body that doesn't resolve is dropped: deleted without running, never retried", async () => {
      await add("{not json");
      const { ran } = recording();
      const handlers: JobHandlers = {
        resolve: () => Result.fail("<root>: not JSON"),
        execute: (effect) => Effect.runPromise(effect),
      };
      const { ran: step } = await runOneDueJob(store, handlers);
      expect(step?.outcome).toBe("dropped");
      expect(ran).toEqual([]);
      expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
    });
  });

  describe("retry: exponential backoff, buried once attempts run out", () => {
    it("each failure schedules the next at 30s, 60s, 120s; the fourth failure: give-up, then buried with its reason and no longer claimed", async () => {
      await add({ n: "x" });
      const { ran, givenUp, handlers } = recording(boom);

      for (const [attempt, delayMs] of [
        [1, 30_000],
        [2, 60_000],
        [3, 120_000],
      ]) {
        const { ran: step } = await runOneDueJob(store, handlers);
        expect(step).toMatchObject({ attempts: attempt, outcome: "retry" });
        expect(await store.nextRunAt()).toBe(Date.now() + delayMs);
        expect(givenUp).toEqual([]);
        setNow((await store.nextRunAt()) ?? Date.now());
      }
      const last = await runOneDueJob(store, handlers);
      expect(last.ran).toMatchObject({ attempts: 4, outcome: "buried" });

      expect(ran).toHaveLength(4);
      expect(givenUp).toEqual([{ n: "x", reason: "failed 4 times: boom" }]);
      expect(
        await sql<{ lastError: string }>('SELECT last_error AS "lastError" FROM jobs'),
      ).toEqual([{ lastError: "failed 4 times: boom" }]);
      expect(await store.counts()).toEqual({ pending: 0, dead: 1 });
      expect(await store.nextRunAt()).toBeNull();
      advance(60 * 60_000);
      expect((await runOneDueJob(store, handlers)).ran).toBeNull();
    });

    it("a kind's own maxAttempts: one attempt means the first failure buries it", async () => {
      await add({ n: "once", maxAttempts: 1 });
      await add({ n: "twice", maxAttempts: 2 });
      const { givenUp, handlers } = recording(boom);

      expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("buried");
      expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("retry");
      setNow((await store.nextRunAt()) ?? Date.now());
      expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("buried");
      expect(givenUp.map((g) => g.reason)).toEqual([
        "failed 1 times: boom",
        "failed 2 times: boom",
      ]);
    });

    it("backoff counts from **the moment the failure is recorded**, not from when the job was claimed", async () => {
      await add({ n: "slow" });
      const { handlers } = recording(() =>
        Effect.suspend(() => {
          advance(80_000);
          return boom();
        }),
      );
      await runOneDueJob(store, handlers);
      expect(await store.nextRunAt()).toBe(T0 + 80_000 + 30_000);
    });

    it("a defect, or a run that rejects outright, counts as a failure too: never silently dropped", async () => {
      await add({ n: "dies" });
      await add({ n: "rejects" });
      const { handlers } = recording(() => Effect.die(new Error("bug")));
      expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("retry");
      const rejecting: JobHandlers = {
        resolve: handlers.resolve,
        execute: async () => {
          throw new Error("runtime gone");
        },
      };
      expect((await runOneDueJob(store, rejecting)).ran?.outcome).toBe("retry");
      expect(await store.counts()).toEqual({ pending: 2, dead: 0 });
    });

    it("buried jobs are purged after a retention period", async () => {
      await add({ n: "doomed", maxAttempts: 1 });
      await runOneDueJob(store, recording(boom).handlers);
      expect((await store.counts()).dead).toBe(1);
      await store.pruneDead(Date.now());
      expect((await store.counts()).dead).toBe(1);
      await store.pruneDead(Date.now() + 1);
      expect((await store.counts()).dead).toBe(0);
    });
  });

  describe("lease: the process dies mid-run", () => {
    it("a claimed job is not reclaimed within its lease; after the lease it runs again, and that attempt counts", async () => {
      await add({ n: "crashes" });
      expect((await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS))?.attempts).toBe(1);

      const { handlers } = recording();
      advance(JOB_DEFAULT_TIMEOUT_MS - 1);
      expect((await runOneDueJob(store, handlers)).ran).toBeNull();

      advance(1);
      expect((await runOneDueJob(store, handlers)).ran).toMatchObject({
        attempts: 2,
        outcome: "done",
      });
    });

    it("a kind allowed longer than the default lease is not claimed again while it runs", async () => {
      const long = 10 * JOB_DEFAULT_TIMEOUT_MS;
      await add({ n: "long", timeoutMs: long });
      const reclaims: (number | null)[] = [];
      const { handlers } = recording(() =>
        Effect.promise(async () => {
          advance(JOB_DEFAULT_TIMEOUT_MS);
          reclaims.push((await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS))?.id ?? null);
        }),
      );
      expect((await runOneDueJob(store, handlers)).ran?.outcome).toBe("done");
      expect(reclaims).toEqual([null]);
    });

    it("a job that kills the process every time: the last attempt also never finished, so it is not run again but given up and buried", async () => {
      await add({ n: "poison" });
      for (let i = 0; i < JOB_DEFAULT_MAX_ATTEMPTS; i++) {
        expect(await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS)).not.toBeNull();
        advance(JOB_DEFAULT_TIMEOUT_MS);
      }
      const { ran, givenUp, handlers } = recording();
      const { ran: step } = await runOneDueJob(store, handlers);

      expect(step?.outcome).toBe("buried");
      expect(ran).toEqual([]);
      expect(givenUp).toEqual([
        {
          n: "poison",
          reason: `attempt ${JOB_DEFAULT_MAX_ATTEMPTS} never finished (runner died mid-job)`,
        },
      ]);
      expect(await store.counts()).toEqual({ pending: 0, dead: 1 });
    });

    it("buried even if the give-up itself fails: burying is the loss cut", async () => {
      await add({ n: "poison", maxAttempts: 1 });
      await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS);
      advance(JOB_DEFAULT_TIMEOUT_MS);
      const { handlers } = recording(undefined, { giveUpFails: true });
      const { ran } = await runOneDueJob(store, handlers);
      expect(ran?.outcome).toBe("buried");
      expect(ran?.giveUpError).toBe("give-up exploded");
      expect((await store.counts()).dead).toBe(1);
    });
  });

  describe("interrupted by the signal", () => {
    it("a run cut off before it settled writes nothing: the row stays claimed, as after a crash", async () => {
      await add({ n: "long" });
      const controller = new AbortController();
      const { handlers } = recording(() =>
        Effect.suspend(() => {
          controller.abort("shutdown");
          return Effect.never;
        }),
      );
      const { ran } = await runOneDueJob(store, handlers, controller.signal);

      expect(ran).toMatchObject({ attempts: 1, outcome: "interrupted", interruptedBy: "shutdown" });
      expect(await store.nextRunAt()).toBe(T0 + JOB_DEFAULT_TIMEOUT_MS);
      advance(JOB_DEFAULT_TIMEOUT_MS);
      expect((await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS))?.attempts).toBe(2);
    });

    it("a run that finished before the signal still counts", async () => {
      await add({ n: "just-made-it" });
      const controller = new AbortController();
      const { handlers } = recording();
      const finishing: JobHandlers = {
        resolve: handlers.resolve,
        execute: async (effect, signal) => {
          const result = await Effect.runPromise(effect, { signal });
          controller.abort("shutdown");
          return result;
        },
      };
      expect((await runOneDueJob(store, finishing, controller.signal)).ran?.outcome).toBe("done");
      expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
    });
  });
});
