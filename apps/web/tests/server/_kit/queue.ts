import { Effect, Result } from "effect";
import type { JobDefinition, JobOf } from "@/lib/server/jobs/define";
import { type Enqueued, JobQueue } from "@/lib/server/jobs/queue";
import { resolveJob } from "@/lib/server/jobs/registry";
import { runClaimed } from "@/lib/server/jobs/runner";
import type { JobStore } from "@/lib/server/jobs/store";
import { runBackground } from "@/lib/server/runtime";
import { syncAccountJob } from "@/lib/server/sync/round";

// No worker runs in tests: enqueued jobs are collected in an array (fake `JobQueue`) and handed to
// the real runner, one claimed row at a time, over a ledger that only records what was settled.

export const captureQueue = () => {
  const sent: Enqueued[] = [];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, JobQueue, {
      send: (batch) => Effect.sync(() => void sent.push(...batch)),
    });
  const syncJobs = () => bodiesOf(syncAccountJob, sent);
  return { sent, provide, syncJobs };
};

/** The bodies of one definition's jobs, typed by it. */
export const bodiesOf = <K extends string, P>(
  definition: JobDefinition<K, P>,
  sent: readonly Enqueued[],
): JobOf<JobDefinition<K, P>>[] =>
  sent.flatMap((m) =>
    m.job.kind === definition.kind ? [m.job as JobOf<JobDefinition<K, P>>] : [],
  );

const settledOnly = (): JobStore => {
  const none = async () => {};
  return {
    add: none,
    claimNext: async () => null,
    extendLease: none,
    done: none,
    retryAt: none,
    bury: none,
    release: none,
    nextRunAt: async () => null,
    pruneDead: none,
    counts: async () => ({ pending: 0, dead: 0 }),
  };
};

/**
 * Runs one stored body as attempt `attempts` through the production runner and returns what it
 * decided. `run` replaces the job's own work (to make it fail); jobs it enqueues land in `sent`.
 */
export const consumeJob = async (
  body: unknown,
  options: { attempts?: number; run?: Effect.Effect<void, Error> } = {},
) => {
  const sent: Enqueued[] = [];
  const ran = await runClaimed(
    settledOnly(),
    { id: 1, body: JSON.stringify(body), attempts: options.attempts ?? 1 },
    {
      resolve: (stored) => {
        const { run } = options;
        const resolved = resolveJob(stored);
        return run ? Result.map(resolved, (job) => ({ ...job, run })) : resolved;
      },
      execute: (effect, signal) =>
        runBackground(
          Effect.provideService(effect, JobQueue, {
            send: (batch) => Effect.sync(() => void sent.push(...batch)),
          }),
          signal,
        ),
    },
  );
  return { outcome: ran.outcome, sent };
};
