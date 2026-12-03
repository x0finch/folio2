import { Effect } from "effect";
import { type HistoryRange, toPortfolioCurve } from "@/lib/core/history";
import { MANUAL_CONNECTOR_ID } from "@/lib/core/manual";
import {
  assemblePortfolioSnapshotData,
  floorToHour,
  GAIN_START_FLOOR_MS,
  GAIN_WINDOW_MS,
  type OverviewView,
  overviewFromSnapshotData,
} from "@/lib/core/portfolio";
import { snapshotsFromWire } from "@/lib/core/snapshot-wire";
import { handleListAccounts } from "@/lib/server/accounts/list";
import { handleGetFiatRefs } from "@/lib/server/portfolio/fiat-refs";
import { handleGetPortfolioHistory } from "@/lib/server/portfolio/get-history";
import { handleGetSnapshots } from "@/lib/server/portfolio/snapshots";
import { handleGetValuationSettings } from "@/lib/server/settings/valuation";
import { handleGetTokenEnrichment } from "@/lib/server/tokens/enrichment";
import type { AccountSync, PriceMove } from "./tool-output";

// The owner's portfolio as the home page computes it: the same handlers, then the same pure
// assembly the browser runs. Cache reads only; display metadata (platform names, logos) is left
// out because no tool reports it.

/** The default portfolio's overview, priced live, with its 24h gains. */
export const readOverview = Effect.gen(function* () {
  const now = Date.now();
  const anchor = floorToHour(now);
  const [accounts, snapshotsNow, snapshotsPrev, settings, enrichment, fiatRefs] = yield* Effect.all(
    [
      handleListAccounts({}),
      Effect.map(handleGetSnapshots({ at: now }), snapshotsFromWire),
      Effect.map(
        handleGetSnapshots({ at: anchor - GAIN_WINDOW_MS, after: anchor - GAIN_START_FLOOR_MS }),
        snapshotsFromWire,
      ),
      handleGetValuationSettings(),
      handleGetTokenEnrichment(),
      handleGetFiatRefs({}),
    ],
    { concurrency: "unbounded" },
  );
  const active = accounts.filter((account) => account.archivedAt == null);
  const overview: OverviewView = overviewFromSnapshotData(
    assemblePortfolioSnapshotData({
      accounts: active,
      snapshotsNow,
      snapshotsPrev,
      enriched: new Map(enrichment.enriched),
      mode: settings.valuationMode,
      platformMeta: [],
      connectorMeta: [],
      fiatRefs: fiatRefs.fiatRefs,
      now: anchor,
    }),
  );
  const takenAt = new Map(snapshotsNow.map((snapshot) => [snapshot.accountId, snapshot.takenAt]));
  const accountSyncs: ReadonlyArray<AccountSync> = active.map((account) => ({
    id: account.id,
    label: account.label,
    manual: account.connectorId === MANUAL_CONNECTOR_ID,
    syncedAt: takenAt.get(account.id) ?? null,
  }));
  // The market's own 24h move per token, the same figure get_token_price reports.
  const priceMoves = new Map<string, PriceMove>(
    enrichment.enriched.flatMap(([, token]) =>
      token.price?.change24h == null
        ? []
        : [[token.id, { change24h: token.price.change24h, asOf: token.price.asOf }] as const],
    ),
  );
  return { overview, accounts: accountSyncs, priceMoves };
});

/**
 * Net worth over `range`, ending at the live total, as the home chart draws it, with when a synced
 * account was actually observed: the curve carries each account's last value across the days between.
 */
export const readHistory = (range: HistoryRange) =>
  Effect.gen(function* () {
    const [raw, { overview, accounts }] = yield* Effect.all(
      [handleGetPortfolioHistory({ range }), readOverview],
      { concurrency: "unbounded" },
    );
    const synced = new Set(accounts.filter((a) => !a.manual).map((a) => a.id));
    return {
      series: toPortfolioCurve(raw, overview),
      observedAt:
        synced.size === 0
          ? undefined
          : raw.rows.filter((row) => synced.has(row.accountId)).map((row) => row.takenAt),
    };
  });

/** Every token the owner holds or held, with its cached price. */
export const readTokens = Effect.map(handleGetTokenEnrichment(), ({ enriched }) =>
  enriched.map(([, token]) => token),
);
