import { Effect } from "effect";
import { type HistoryRange, toPortfolioCurve } from "@/lib/core/history";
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
  const lastSyncAt = snapshotsNow.reduce<number | null>(
    (latest, snapshot) => (latest === null ? snapshot.takenAt : Math.max(latest, snapshot.takenAt)),
    null,
  );
  return { overview, accounts: active.length, lastSyncAt };
});

/** Net worth over `range`, ending at the live total, as the home chart draws it. */
export const readHistory = (range: HistoryRange) =>
  Effect.gen(function* () {
    const [raw, { overview }] = yield* Effect.all(
      [handleGetPortfolioHistory({ range }), readOverview],
      { concurrency: "unbounded" },
    );
    return toPortfolioCurve(raw, overview);
  });

/** Every token the owner holds or held, with its cached price. */
export const readTokens = Effect.map(handleGetTokenEnrichment(), ({ enriched }) =>
  enriched.map(([, token]) => token),
);
