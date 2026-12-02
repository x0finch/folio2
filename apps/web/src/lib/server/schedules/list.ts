import { GlobalDatabase } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Clock, Effect } from "effect";
import { DEAD_JOB_RETENTION_MS } from "@/lib/server/jobs/constants";
import { type Enqueued, enqueue, jobOf } from "@/lib/server/jobs/queue";
import { dailyUserJobs } from "@/lib/server/jobs/user-jobs";
import { withGlobalDb } from "@/lib/server/runtime";
import { refIndexJob } from "@/lib/server/sync/ref-index";
import { fanOutAllUsers } from "@/lib/server/sync/round-start";
import type { ScheduleTiming } from "./ticks";

// The recurring runs, in UTC. Each only enqueues or does one bounded statement, no network: the
// worker runs the jobs one at a time, each with its own retries. Failures reach the scheduler,
// which retries the run and records the tick only once it succeeded.

const log = getLogger(["folio", "schedules"]);

export interface Schedule extends ScheduleTiming {
  readonly run: Effect.Effect<void, Error>;
}

// Lists users, so there is no userId to scope by: goes through GlobalDatabase.
const listUserIds = withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.accounts.listUserIds()));

/** Per-user jobs give per-user failure isolation; the ref index is one job for the deployment. */
export const fanOutDaily = (userIds: readonly string[]): Effect.Effect<{ jobs: number }> => {
  const batch: Enqueued[] = [jobOf(refIndexJob, {}), ...userIds.flatMap(dailyUserJobs)];
  return Effect.as(enqueue(batch), { jobs: batch.length });
};

const enqueueDailyJobs: Effect.Effect<void, Error> = Effect.gen(function* () {
  const userIds = yield* listUserIds;
  const result = yield* fanOutDaily(userIds);
  log.info("daily jobs enqueued", { users: userIds.length, ...result });
});

// Per-user failures are contained inside fanOutAllUsers.
const sweepAllUsers: Effect.Effect<void, Error> = Effect.gen(function* () {
  const userIds = yield* listUserIds;
  log.info("sweep start", { users: userIds.length });
  const result = yield* fanOutAllUsers(userIds);
  log.info("sweep enqueued", { ...result });
});

const pruneDeadJobs: Effect.Effect<void, Error> = withGlobalDb(
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* (yield* GlobalDatabase).jobs.pruneDead(now - DEAD_JOB_RETENTION_MS);
  }),
);

/**
 * The sweep sits at half past so it never fires with a daily run (tests/schedules.test.ts pins
 * this); hourly gives the 24h PnL segmentation its cut points.
 */
export const SCHEDULES: readonly Schedule[] = [
  { name: "daily", hour: 23, minute: 0, run: enqueueDailyJobs },
  { name: "sweep", minute: 30, run: sweepAllUsers },
  { name: "prune-dead-jobs", hour: 4, minute: 15, run: pruneDeadJobs },
];
