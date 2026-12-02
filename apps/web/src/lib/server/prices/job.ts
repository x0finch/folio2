import { type BalanceRawRow, Database, type DbRequest, type NotFound } from "@folio/db";
import { Oracle, type RefreshStaleReport } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Effect, Schema } from "effect";
import { refreshableTokenIds, userDisplayBalances } from "@/lib/core/token-model";
import { PRICES_IDS_PER_RUN, PRICES_TIMEOUT_MS } from "@/lib/server/jobs/constants";
import { defineJob } from "@/lib/server/jobs/define";
import { enqueue, jobOf } from "@/lib/server/jobs/queue";
import { manualBalancesForWarm } from "@/lib/server/manual/store";
import { forUser } from "@/lib/server/runtime";

// Where holdings prices are fetched: the hourly sweep enqueues a `prices` job per user and this handler fetches in
// batches of 100 and writes the price table; revaluation and display only read the table.

const log = getLogger(["folio", "jobs", "prices"]);

/**
 * The tokens the user is looking at now: latest snapshot + manual synthetic balances, through the same dust gate
 * (`refreshableTokenIds`). The display's stale set must be a subset of this, or stale tokens never refresh.
 * Snapshot balances are raw tuples (`latestRaw`): only four columns needed.
 */
const heldTokenIdsOf = (
  snapshotRows: readonly BalanceRawRow[],
): Effect.Effect<string[], NotFound, Database | DbRequest> =>
  Effect.gen(function* () {
    const accounts = yield* (yield* Database).accounts.list();
    // Manual accounts write no snapshots: synthesize balances from their creds, or manual-only users' tokens never get priced.
    const manualBalances = yield* manualBalancesForWarm(accounts);
    return refreshableTokenIds(userDisplayBalances(snapshotRows, manualBalances));
  });

/**
 * Refreshes stale or missing prices / meta in one id batch of at most `PRICES_IDS_PER_RUN`. A failure to warm is logged loudly.
 * Anything written changes what the user's page shows, so it bumps their data version (the price table is shared, so no trigger can).
 */
const refreshPricesOf = (
  ids: readonly string[],
): Effect.Effect<RefreshStaleReport, never, Oracle | Database | DbRequest> =>
  Effect.gen(function* () {
    const report = yield* (yield* Oracle).tokens.refreshStale(ids);
    const meta = { ids: ids.length, ...report };
    if (report.degraded) log.warn("held prices partially refreshed", meta);
    else log.debug("held prices refreshed", meta);
    if (report.prices > 0 || report.infos > 0) yield* (yield* Database).dataVersion.bump();
    return report;
  });

/** Splits into run-sized chunks; empty input gives one empty chunk (the planning run still "refreshes", with no network). */
export const chunkTokenIds = (
  ids: readonly string[],
  size: number = PRICES_IDS_PER_RUN,
): string[][] => {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out.length === 0 ? [[]] : out;
};

const PricesPayload = {
  userId: Schema.NonEmptyString,
  /** Absent: plan the run (compute ids now, refresh the first chunk, enqueue the rest). `isMaxLength` bounds one run's work. */
  tokenIds: Schema.optional(
    Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(PRICES_IDS_PER_RUN)),
  ),
};

/**
 * The planning run (no `tokenIds`) refreshes the first chunk and enqueues the rest; a chunk run refreshes only its own.
 * Refresh before enqueue: refresh is idempotent, enqueue isn't, so a retry after a failure doesn't re-enqueue the later
 * chunks twice.
 */
const refreshHeldPrices = (
  job: Schema.Struct.Type<typeof PricesPayload>,
): Effect.Effect<void, Error> =>
  forUser(
    job.userId,
    Effect.gen(function* () {
      if (job.tokenIds) {
        yield* refreshPricesOf(job.tokenIds);
        return;
      }
      const { balances } = yield* (yield* Database).snapshots.latestRaw();
      const [head = [], ...rest] = chunkTokenIds(yield* heldTokenIdsOf(balances));
      yield* refreshPricesOf(head);
      if (rest.length === 0) return;
      log.info("held prices split across jobs", { jobs: rest.length + 1 });
      yield* enqueue(rest.map((tokenIds) => jobOf(pricesJob, { userId: job.userId, tokenIds })));
    }),
  );

/** Refresh a user's held-token prices. */
export const pricesJob = defineJob({
  kind: "prices",
  payload: PricesPayload,
  run: refreshHeldPrices,
  timeoutMs: PRICES_TIMEOUT_MS,
});
