import { Context, Effect, Option } from "effect";
import { runnerQueue } from "@/lib/server/platform/job-queue";
import type { Job } from "./message";

// Jobs go to the `jobs` table; to the caller it behaves like a queue.

/** `delaySeconds` see `AFTER_SYNC_DELAY_SECONDS`. */
export interface Enqueued {
  readonly job: Job;
  readonly delaySeconds?: number;
}

/**
 * Optional service: production falls back to the platform's ledger; tests provide a fake that
 * collects messages, so nothing runs behind their back.
 */
export class JobQueue extends Context.Service<
  JobQueue,
  {
    readonly send: (batch: readonly Enqueued[]) => Effect.Effect<void>;
    readonly poke: Effect.Effect<void>;
  }
>()("web/JobQueue") {}

const port = Effect.map(
  Effect.serviceOption(JobQueue),
  Option.getOrElse(() => runnerQueue),
);

/** Empty batches don't touch the ledger. */
export const enqueue = (batch: readonly Enqueued[]): Effect.Effect<void> =>
  batch.length === 0 ? Effect.void : Effect.flatMap(port, (queue) => queue.send(batch));

export const pokeRunner: Effect.Effect<void> = Effect.flatMap(port, (queue) => queue.poke);
