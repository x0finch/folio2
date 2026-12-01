import { type DbClient, databaseTickets, GlobalDatabase, provideDbClient } from "@folio/db";
import { type Context, Effect } from "effect";
import { DEAD_JOB_RETENTION_MS } from "@/lib/server/jobs/constants";
import type { JobQueue } from "@/lib/server/jobs/queue";
import { databaseConnection } from "./database";

// The producer side of the job ledger. Web requests and the worker share the `jobs` table and one
// thing in memory: this wake-up. Run them as two processes and it becomes the worker's own poll.
let wakeWorker = (): void => {};

/** Called once by the process that runs a worker; without one, jobs simply wait in the table. */
export const connectWorker = (wake: () => void): void => {
  wakeWorker = wake;
};

let tickets: Context.Context<GlobalDatabase> | undefined;

const onLedger = <A>(
  op: (jobs: GlobalDatabase["Service"]["jobs"]) => Effect.Effect<A, never, DbClient>,
): Effect.Effect<A> =>
  Effect.suspend(() => {
    tickets ??= databaseTickets();
    return Effect.flatMap(GlobalDatabase, (db) => op(db.jobs)).pipe(
      provideDbClient(databaseConnection()),
      Effect.provide(tickets),
    );
  });

// Failures are defects: a cron that couldn't enqueue should fail loudly. One statement per batch.
export const runnerQueue: JobQueue["Service"] = {
  send: (batch) =>
    onLedger((jobs) => {
      const now = Date.now();
      return jobs.add(
        batch.map((j) => ({
          body: JSON.stringify(j.job),
          runAt: now + (j.delaySeconds ?? 0) * 1000,
        })),
      );
    }).pipe(Effect.tap(() => Effect.sync(() => wakeWorker()))),

  // Called on every schedule tick: prunes dead jobs (hourly is enough) and nudges the worker.
  poke: onLedger((jobs) => jobs.pruneDead(Date.now() - DEAD_JOB_RETENTION_MS)).pipe(
    Effect.tap(() => Effect.sync(() => wakeWorker())),
  ),
};
