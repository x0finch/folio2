import { Database } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Clock, Effect, Schema } from "effect";
import { defineJob } from "@/lib/server/jobs/define";
import { forUser } from "@/lib/server/runtime";

// Display-note retention: notes rarely change but each sync rewrites them (a note-bearing snapshot row is 25x larger).
// The UI reads only each account's latest note; history notes are read only by export, so old ones are pruned (one
// UPDATE, zero migration, clears existing data) rather than deduplicated. 7 days keeps recent export context.
// Why notes only, and why the latest snapshot per account is never pruned: see `SnapshotStore.pruneNotes`.
const NOTE_RETENTION_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * Prunes one user's notes outside retention; the daily schedule enqueues one per user. No upstream.
 * Idempotent (both UPDATEs gate on `note IS NOT NULL`); the window is computed from `Clock` when it runs, not when
 * enqueued. Logs carry counts only.
 */
export const pruneNotesJob = defineJob({
  kind: "prune-notes",
  payload: { userId: Schema.NonEmptyString },
  run: ({ userId }) =>
    forUser(
      userId,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const pruned = yield* (yield* Database).snapshots.pruneNotes(
          now - NOTE_RETENTION_DAYS * DAY_MS,
        );
        getLogger(["folio", "jobs"]).info("prune notes done", pruned);
      }),
    ),
});
