import { GlobalDatabase } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Cause, Effect, Exit } from "effect";
import { pokeRunner } from "@/lib/server/jobs/queue";
import { fanOutDaily } from "@/lib/server/jobs/schedule";
import { runAtEdge, withGlobalDb } from "@/lib/server/runtime";
import { enqueueRefIndexIfStale } from "@/lib/server/sync/ref-index";
import { fanOutAllUsers } from "@/lib/server/sync/round";
import { configureLogging } from "./log";

const cronLog = getLogger(["folio", "cron"]);

// Lists users, so there is no userId to scope by: goes through GlobalDatabase.
const listUserIds = withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.accounts.listUserIds()));

// Daily per-user jobs; enqueue only, no pruning or network here. Failures propagate to the caller.
const enqueueDailyJobs = (cron: string): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const userIds = yield* listUserIds;
    const result = yield* fanOutDaily(userIds);
    cronLog.info("daily jobs enqueued", { cron, users: userIds.length, ...result });
  });

// Enqueue-only sweep: the worker runs the syncs one at a time, each with its own retries.
// Per-user failures are contained inside fanOutAllUsers.
const sweepAllUsers = (cron: string): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const userIds = yield* listUserIds;
    cronLog.info("cron sweep start", { cron, users: userIds.length });
    const result = yield* fanOutAllUsers(userIds);
    cronLog.info("cron sweep enqueued", { cron, ...result });
  });

/**
 * One scheduled run; `cron` is the expression that fired, for the logs. Always pokes the queue
 * (dead-job pruning, and a nudge for the worker); a poke failure is logged without masking the job error.
 */
export async function runCron(kind: "daily" | "sweep", cron: string): Promise<void> {
  await configureLogging();
  try {
    await runAtEdge(
      (kind === "daily" ? enqueueDailyJobs(cron) : sweepAllUsers(cron)).pipe(
        Effect.ensuring(
          Effect.exit(pokeRunner).pipe(
            Effect.tap((exit) =>
              Exit.isFailure(exit)
                ? Effect.sync(() =>
                    cronLog.error("runner poke failed", { cron, error: Cause.pretty(exit.cause) }),
                  )
                : Effect.void,
            ),
          ),
        ),
      ),
    );
  } catch (err) {
    // Log here, where the cron is known, then rethrow so the scheduler leaves the tick unrecorded.
    cronLog.error("cron threw", {
      cron,
      error: err instanceof Error ? err.message : String(err),
      code: (err as { code?: string })?.code,
    });
    throw err;
  }
}

/** Start-up check: a missing or week-old ref index is refreshed now instead of at the next daily run. Never rejects. */
export async function refreshStaleRefIndex(): Promise<void> {
  try {
    await runAtEdge(enqueueRefIndexIfStale);
  } catch (err) {
    cronLog.error("ref index check failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
