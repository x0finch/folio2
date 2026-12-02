import { Effect, Result } from "effect";
import type { JobDefinition, JobOf } from "@/lib/server/jobs/define";
import { type Enqueued, JobQueue } from "@/lib/server/jobs/queue";
import { resolveJob } from "@/lib/server/jobs/registry";
import { runClaimed } from "@/lib/server/jobs/runner";
import type { JobStore } from "@/lib/server/jobs/store";
import { runBackground } from "@/lib/server/runtime";
import { syncRoundJob } from "@/lib/server/sync/round-job";
import { sql } from "./database";

// No worker runs in tests. Jobs sent through `enqueue` are collected in an array (fake `JobQueue`);
// jobs a database op inserts inside its own transaction land in the real `jobs` table and are taken
// from there. Either way they are handed to the real runner, one claimed row at a time, over a
// ledger that only records what was settled.

export const captureQueue = () => {
  const sent: Enqueued[] = [];
  const wakes = { count: 0 };
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, JobQueue, {
      send: (batch) => Effect.sync(() => void sent.push(...batch)),
      wake: Effect.sync(() => void wakes.count++),
    });
  return { sent, wakes, provide };
};

/** Removes and returns the live jobs of `kind` from the table, oldest first. */
const takeJobs = async <K extends string, P>(
  definition: JobDefinition<K, P>,
): Promise<JobOf<JobDefinition<K, P>>[]> => {
  const rows = await sql<{ id: number; body: string }>(
    "DELETE FROM jobs WHERE dead_at IS NULL AND body::json ->> 'kind' = ? RETURNING id, body",
    definition.kind,
  );
  return rows
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((row) => JSON.parse(row.body) as JobOf<JobDefinition<K, P>>);
};

/** The `sync-round` jobs committed so far, taken off the table. */
export const takeRoundJobs = () => takeJobs(syncRoundJob);

/** Kinds of the live jobs left in the table, oldest first, without taking them. */
export const tableKinds = async (): Promise<string[]> =>
  (await sql<{ body: string }>("SELECT body FROM jobs WHERE dead_at IS NULL ORDER BY id")).map(
    (row) => (JSON.parse(row.body) as { kind: string }).kind,
  );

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
 * decided. `run` replaces the job's own work (to make it fail); `signal` stops it midway, as a
 * shutdown would; jobs it sends through `enqueue` land in `sent`.
 */
export const consumeJob = async (
  body: unknown,
  options: { attempts?: number; run?: Effect.Effect<void, Error>; signal?: AbortSignal } = {},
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
            wake: Effect.void,
          }),
          signal,
        ),
    },
    options.signal,
  );
  return { outcome: ran.outcome, sent };
};
