import { Context, Effect, Option } from "effect";
import { runnerQueue } from "@/lib/server/platform/job-queue";
import type { JobDefinition } from "./define";

// Jobs go to the `jobs` table. This module knows definitions only as types, so handlers can enqueue
// their own follow-ups while the registry imports them.

/** The stored body: `kind` plus the definition's payload. */
interface JobBody {
  readonly kind: string;
  readonly [field: string]: unknown;
}

export interface Enqueued {
  readonly job: JobBody;
}

/** One job for `enqueue`, its payload checked against the definition. */
export const jobOf = <K extends string, P extends object>(
  definition: JobDefinition<K, P>,
  payload: NoInfer<P>,
): Enqueued => ({ job: { kind: definition.kind, ...payload } });

/** The text a job is stored as, for database ops that insert jobs inside their own transaction. */
export const bodyOf = (enqueued: Enqueued): string => JSON.stringify(enqueued.job);

/**
 * Optional service: production falls back to the platform's ledger; tests provide a fake that
 * collects jobs, so nothing runs behind their back.
 */
export class JobQueue extends Context.Service<
  JobQueue,
  {
    readonly send: (batch: readonly Enqueued[]) => Effect.Effect<void>;
    /** Jobs were committed some other way (inside a database op's transaction): look now. */
    readonly wake: Effect.Effect<void>;
  }
>()("web/JobQueue") {}

const port = Effect.map(
  Effect.serviceOption(JobQueue),
  Option.getOrElse(() => runnerQueue),
);

/** Empty batches don't touch the ledger. */
export const enqueue = (batch: readonly Enqueued[]): Effect.Effect<void> =>
  batch.length === 0 ? Effect.void : Effect.flatMap(port, (queue) => queue.send(batch));

/** Call after the commit: the worker would otherwise find those jobs only at its next poll. */
export const wakeWorker: Effect.Effect<void> = Effect.flatMap(port, (queue) => queue.wake);
