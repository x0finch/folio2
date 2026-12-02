import { type ClaimedJob, type DbClient, GlobalDatabase, type NewJob } from "@folio/db";
import { Effect } from "effect";
import { withGlobalDb } from "@/lib/server/runtime";

// The job ledger as the runner sees it: the `jobs` table through `GlobalDatabase`, one statement per call.
// A call is atomic; a sequence of calls is not, so enqueues may land while a job runs. Safe because nothing but the runner touches a claimed row.

export interface JobStore {
  add(jobs: readonly NewJob[]): Promise<void>;
  /** Claims one due job: counts the attempt and pushes `run_at` out by the lease. */
  claimNext(now: number, leaseMs: number): Promise<ClaimedJob | null>;
  /** Moves a claimed job's lease to `until`. */
  extendLease(id: number, until: number): Promise<void>;
  done(id: number): Promise<void>;
  retryAt(id: number, runAt: number, error: string): Promise<void>;
  /** Kept for inspection, never claimed again. */
  bury(id: number, now: number, error: string): Promise<void>;
  /** Hands a claimed job back unrun, without the attempt the claim counted. */
  release(id: number, now: number): Promise<void>;
  nextRunAt(): Promise<number | null>;
  pruneDead(before: number): Promise<void>;
  counts(): Promise<{ pending: number; dead: number }>;
}

type Ledger = GlobalDatabase["Service"]["jobs"];

const run = <A>(op: (ledger: Ledger) => Effect.Effect<A, never, DbClient>): Promise<A> =>
  Effect.runPromise(withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => op(db.jobs))));

export const databaseJobStore = (): JobStore => ({
  add: (jobs) => run((ledger) => ledger.add(jobs)),
  claimNext: (now, leaseMs) => run((ledger) => ledger.claimNext(now, leaseMs)),
  extendLease: (id, until) => run((ledger) => ledger.extendLease(id, until)),
  done: (id) => run((ledger) => ledger.done(id)),
  retryAt: (id, runAt, error) => run((ledger) => ledger.retryAt(id, runAt, error)),
  bury: (id, now, error) => run((ledger) => ledger.bury(id, now, error)),
  release: (id, now) => run((ledger) => ledger.release(id, now)),
  nextRunAt: () => run((ledger) => ledger.nextRunAt()),
  pruneDead: (before) => run((ledger) => ledger.pruneDead(before)),
  counts: () => run((ledger) => ledger.counts()),
});
