import { GlobalRefIndexService } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Clock, Effect, Option } from "effect";
import { toError } from "@/lib/server/errors";
import { REF_INDEX_MAX_AGE_MS, REF_INDEX_TIMEOUT_MS } from "@/lib/server/jobs/constants";
import { defineJob } from "@/lib/server/jobs/define";
import { enqueue, jobOf } from "@/lib/server/jobs/queue";
import { refIndexService } from "@/lib/server/oracle";
import { runBackground, withGlobalDb } from "@/lib/server/runtime";

const log = getLogger(["folio", "jobs", "ref-index"]);

/**
 * Refetches the upstream's coin list and diff-writes `global_token_ref_index`. Owned by no user; a diff write, so idempotent.
 * Upstream failures are not degraded: there is no stale value to fall back on, so the job fails and the runner retries.
 */
const refreshRefIndex: Effect.Effect<void, Error> = Effect.suspend(() =>
  withGlobalDb(
    Effect.gen(function* () {
      const report = yield* (yield* GlobalRefIndexService).warm();
      log.info("ref index refreshed", {
        rows: report.rows,
        skipped: report.skipped,
        unmatchedPlatforms: report.unmatchedPlatforms.length,
        inserted: report.inserted,
        updated: report.updated,
        deleted: report.deleted,
      });
    }).pipe(Effect.provide(refIndexService()), Effect.mapError(toError)),
  ),
);

export const refIndexJob = defineJob({
  kind: "ref-index",
  payload: {},
  run: () => refreshRefIndex,
  timeoutMs: REF_INDEX_TIMEOUT_MS,
});

/** Enqueues a `ref-index` run when the index was never refreshed or is older than a week. */
const enqueueRefIndexIfStale: Effect.Effect<void, Error> = Effect.suspend(() =>
  withGlobalDb(
    Effect.gen(function* () {
      const refreshedAt = yield* (yield* GlobalRefIndexService).refreshedAt();
      const now = yield* Clock.currentTimeMillis;
      const stale = Option.match(refreshedAt, {
        onNone: () => true,
        onSome: (at) => now - at > REF_INDEX_MAX_AGE_MS,
      });
      if (!stale) return;
      yield* enqueue([jobOf(refIndexJob, {})]);
      log.info("ref index stale at start-up, refresh enqueued", {
        refreshedAt: Option.getOrNull(refreshedAt),
      });
    }).pipe(Effect.provide(refIndexService()), Effect.mapError(toError)),
  ),
);

/** Start-up check: a missing or week-old ref index is refreshed now instead of at the next daily run. Never rejects. */
export async function refreshStaleRefIndex(): Promise<void> {
  try {
    await runBackground(enqueueRefIndexIfStale);
  } catch (err) {
    log.error("ref index check failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
