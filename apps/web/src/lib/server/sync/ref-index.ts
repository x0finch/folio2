import { GlobalRefIndexService } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Effect } from "effect";
import { toError } from "@/lib/server/errors";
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
