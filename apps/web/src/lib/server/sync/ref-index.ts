import { GlobalRefIndexService } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Clock, Effect, Option } from "effect";
import { toError } from "@/lib/server/errors";
import { REF_INDEX_MAX_AGE_MS } from "@/lib/server/jobs/constants";
import { enqueue } from "@/lib/server/jobs/queue";
import { refIndexService } from "@/lib/server/oracle";
import { withGlobalDb } from "@/lib/server/runtime";

const log = getLogger(["folio", "jobs", "ref-index"]);

/**
 * Consumer of `ref-index`: refetches the upstream's coin list and diff-writes `global_token_ref_index`.
 * Upstream failures are not degraded: there is no stale value to fall back on, so the job fails and the runner retries.
 */
export const runRefIndexJob: Effect.Effect<void, Error> = Effect.suspend(() =>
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

/** Enqueues a `ref-index` run when the index was never refreshed or is older than a week; true when it did. */
export const enqueueRefIndexIfStale: Effect.Effect<boolean, Error> = Effect.suspend(() =>
  withGlobalDb(
    Effect.gen(function* () {
      const refreshedAt = yield* (yield* GlobalRefIndexService).refreshedAt();
      const now = yield* Clock.currentTimeMillis;
      const stale = Option.match(refreshedAt, {
        onNone: () => true,
        onSome: (at) => now - at > REF_INDEX_MAX_AGE_MS,
      });
      if (!stale) return false;
      yield* enqueue([{ job: { kind: "ref-index" } }]);
      log.info("ref index stale at start-up, refresh enqueued", {
        refreshedAt: Option.getOrNull(refreshedAt),
      });
      return true;
    }).pipe(Effect.provide(refIndexService()), Effect.mapError(toError)),
  ),
);
