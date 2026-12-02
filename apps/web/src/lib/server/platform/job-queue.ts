import { type DbClient, GlobalDatabase, provideDbClient } from "@folio/db";
import { Effect } from "effect";
import type { JobQueue } from "@/lib/server/jobs/queue";
import { databaseConnection } from "./database";

// The producer side of the job ledger. Web requests and the worker share the `jobs` table and one
// thing in memory: this wake-up. Run them as two processes and it becomes the worker's own poll.
let wakeWorker = (): void => {};

/** Called once by the process that runs a worker; without one, jobs simply wait in the table. */
export const connectWorker = (wake: () => void): void => {
  wakeWorker = wake;
};

const onLedger = <A>(
  op: (jobs: GlobalDatabase["Service"]["jobs"]) => Effect.Effect<A, never, DbClient>,
): Effect.Effect<A> =>
  Effect.suspend(() =>
    Effect.flatMap(GlobalDatabase, (db) => op(db.jobs)).pipe(
      provideDbClient(databaseConnection()),
      Effect.provide(GlobalDatabase.layer),
    ),
  );

// Failures are defects: a scheduled run that couldn't enqueue should fail loudly. One statement per batch.
export const runnerQueue: JobQueue["Service"] = {
  send: (batch) =>
    onLedger((jobs) => {
      const now = Date.now();
      return jobs.add(
        batch.map((j) => ({
          body: JSON.stringify(j.job),
          runAt: now + (j.delayMs ?? 0),
        })),
      );
    }).pipe(Effect.tap(() => Effect.sync(() => wakeWorker()))),
};
