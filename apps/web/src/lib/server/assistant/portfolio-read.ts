import { Effect } from "effect";
import { isFungible, viewKind } from "@/lib/core/balance-kind";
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
import type { PortfolioAt, TokenAt } from "./period-output";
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
  const baselineAt = new Map(
    snapshotsPrev.map((snapshot) => [snapshot.accountId, snapshot.takenAt]),
  );
  const accountSyncs: ReadonlyArray<AccountSync> = active.map((account) => ({
    id: account.id,
    label: account.label,
    manual: account.connectorId === MANUAL_CONNECTOR_ID,
    syncedAt: takenAt.get(account.id) ?? null,
    baselineAt: baselineAt.get(account.id) ?? null,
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

/** How far before a moment an account's last sync may be and still count as its value then. */
const SYNC_LOOKBACK_MS = GAIN_START_FLOOR_MS;

/** The portfolio as of `at`: each account's last sync at or before it, manual ones from their ledger. */
export const readPortfolioAt = (at: number) =>
  Effect.gen(function* () {
    const [wire, accounts, enrichment] = yield* Effect.all(
      [
        handleGetSnapshots({ at, after: at - SYNC_LOOKBACK_MS }),
        handleListAccounts({}),
        handleGetTokenEnrichment(),
      ],
      { concurrency: "unbounded" },
    );
    const entries = snapshotsFromWire(wire);
    const known = new Map(enrichment.enriched);
    const manual = new Set(
      accounts.filter((a) => a.connectorId === MANUAL_CONNECTOR_ID).map((a) => a.id),
    );
    const totals = new Map<string, { amount: number; value: number }>();
    for (const entry of entries)
      for (const balance of entry.balances) {
        if (balance.tokenId == null || !isFungible(viewKind(balance))) continue;
        const sum = totals.get(balance.tokenId) ?? { amount: 0, value: 0 };
        totals.set(balance.tokenId, {
          amount: sum.amount + balance.amount,
          value: sum.value + balance.usdValue,
        });
      }
    const tokens: ReadonlyArray<TokenAt> = [...totals].map(([id, sum]) => {
      const token = known.get(id);
      return {
        id,
        symbol: token?.symbol ?? id,
        name: token?.name ?? token?.symbol ?? id,
        amount: sum.amount,
        valueUsd: sum.value,
        priceUsd: sum.amount > 0 ? sum.value / sum.amount : null,
      };
    });
    const synced = entries.filter((entry) => !manual.has(entry.accountId));
    const seen = new Set(entries.map((entry) => entry.accountId));
    const existed = accounts.filter(
      (account) =>
        account.archivedAt == null && !manual.has(account.id) && (account.createdAt ?? 0) <= at,
    );
    return {
      at,
      live: false,
      netWorthUsd: entries.reduce((sum, entry) => sum + entry.totalUsd, 0),
      recorded: entries.length > 0,
      tokens,
      oldestSyncAt: synced.length === 0 ? null : Math.min(...synced.map((entry) => entry.takenAt)),
      missing: existed.filter((account) => !seen.has(account.id)).map((account) => account.label),
      syncedAt: synced.map((entry) => entry.takenAt),
    };
  });

/** The portfolio now, live, as get_holdings reads it. */
export const readPortfolioNow = Effect.map(readOverview, ({ overview, accounts }) => {
  const synced = accounts.filter((account) => !account.manual);
  const tokens: ReadonlyArray<TokenAt> = overview.holdings.flatMap((holding) =>
    holding.token.id === undefined
      ? []
      : [
          {
            id: holding.token.id,
            symbol: holding.token.symbol,
            name: holding.token.name,
            amount: holding.totalAmount ?? 0,
            valueUsd: holding.unpriced === true ? null : holding.totalValue,
            priceUsd: holding.unpriced === true ? null : (holding.token.unitPrice ?? null),
          },
        ],
  );
  const syncs = synced.flatMap((account) => (account.syncedAt === null ? [] : [account.syncedAt]));
  return {
    at: Date.now(),
    live: true,
    netWorthUsd: overview.totalUsd,
    recorded: true,
    tokens,
    oldestSyncAt: syncs.length === 0 ? null : Math.min(...syncs),
    missing: synced.filter((account) => account.syncedAt === null).map((a) => a.label),
    syncedAt: syncs,
  } satisfies PortfolioAt & { readonly syncedAt: ReadonlyArray<number> };
});

/** Every token the owner holds or held, with its cached price. */
export const readTokens = Effect.map(handleGetTokenEnrichment(), ({ enriched }) =>
  enriched.map(([, token]) => token),
);
