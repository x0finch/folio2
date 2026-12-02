import { Database } from "@folio/db";
import { Oracle } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Cause, Effect, Schema } from "effect";
import { DAILY_PRICES_CALLS_PER_RUN } from "@/lib/server/jobs/constants";
import { defineJob } from "@/lib/server/jobs/define";
import { enqueue, jobOf } from "@/lib/server/jobs/queue";
import { manualAccountTokenIds, manualDailyPriceTargets } from "@/lib/server/manual/store";
import { enqueueForUser, forUser, type UserServices } from "@/lib/server/runtime";
import { chunkTokenIds, pricesJob } from "./job";

// Where manual-account daily prices get backfilled: manual accounts write no snapshots, their curve is the
// ledger times daily prices, and reads only read the table. Fed by the hourly sweep (one id-less job per user)
// and by a targeted job after a manual write. One run spends at most `DAILY_PRICES_CALLS_PER_RUN` range
// requests, nearest days first; leftovers enqueue one follow-up, but not if nothing was spent, so the relay can't loop.
// Several jobs may fill the same token concurrently: writes are upserts and the filled-range is unioned on finish.

const log = getLogger(["folio", "jobs", "daily-prices"]);

const DailyPricesPayload = {
  userId: Schema.NonEmptyString,
  /** Absent: all charted tokens; present: a targeted refill, or a follow-up for what one run left. */
  tokenIds: Schema.optional(Schema.Array(Schema.NonEmptyString)),
};

const backfillDailyPrices = (
  job: Schema.Struct.Type<typeof DailyPricesPayload>,
): Effect.Effect<void, Error> =>
  forUser(
    job.userId,
    Effect.gen(function* () {
      const accounts = yield* (yield* Database).accounts.list();
      const all = yield* manualDailyPriceTargets(accounts);
      const only = job.tokenIds ? new Set(job.tokenIds) : undefined;
      const targets = only ? all.filter((t) => only.has(t.tokenId)) : all;
      if (targets.length === 0) return;

      const { tokens, fx } = yield* Oracle;
      let budget = DAILY_PRICES_CALLS_PER_RUN;
      let failed = 0;
      const unfinished: string[] = [];
      for (const t of targets) {
        if (budget <= 0) {
          unfinished.push(t.tokenId);
          continue;
        }
        const report = t.fiatCode
          ? yield* fx.fillDaily(t.fiatCode, t.fromMs, budget)
          : yield* tokens.fillDaily(t.tokenId, t.fromMs, budget);
        budget -= report.calls;
        if (report.failed) failed++;
        else if (!report.done) unfinished.push(t.tokenId);
      }

      const spent = DAILY_PRICES_CALLS_PER_RUN - budget;
      const meta = { targets: targets.length, calls: spent, failed, unfinished: unfinished.length };
      if (spent > 0 || failed > 0) log.info("daily prices filled", meta);
      // Nothing spent with work left means one run can't cover one window; don't re-enqueue the same job forever.
      if (unfinished.length === 0 || spent === 0) return;
      yield* enqueue([jobOf(dailyPricesJob, { userId: job.userId, tokenIds: unfinished })]);
    }),
  );

/** Backfill daily prices / fx for manual accounts. */
export const dailyPricesJob = defineJob({
  kind: "daily-prices",
  payload: DailyPricesPayload,
  run: backfillDailyPrices,
});

/**
 * After a manual write: the account's daily history and its current prices. Without the latter a newly
 * added coin shows at the typed price until the next sync round's `prices` job, then jumps to the
 * market's. Best effort: a failed enqueue is logged and doesn't fail the already-stored write (the next
 * hourly sweep catches up).
 */
export const refillManualPrices = (accountId: string): Effect.Effect<void, never, UserServices> =>
  Effect.gen(function* () {
    const ids = yield* manualAccountTokenIds(accountId);
    if (ids.length === 0) return;
    yield* enqueueForUser((userId) => [
      jobOf(dailyPricesJob, { userId, tokenIds: ids }),
      ...chunkTokenIds(ids).map((tokenIds) => jobOf(pricesJob, { userId, tokenIds })),
    ]);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        log.warn("manual prices refill not queued", { accountId, error: Cause.pretty(cause) }),
      ),
    ),
  );
