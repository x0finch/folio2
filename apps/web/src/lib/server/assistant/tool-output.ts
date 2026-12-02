import type { HistoryPoint } from "@/lib/core/history";
import { downsampleSeries } from "@/lib/core/history";
import type { OverviewView, TokenView } from "@/lib/core/portfolio";

// What the assistant's tools return: compact JSON, units in every field name, amounts as numbers,
// nothing it does not need (no account credentials, no logos). Pure, so it is shaped once and
// tested on its own.

/** Enough for a model to read a trend without spending its context on points. */
export const HISTORY_MAX_POINTS = 60;
export const HOLDINGS_DEFAULT_LIMIT = 25;
export const HOLDINGS_MAX_LIMIT = 200;
const TOKEN_MATCHES_MAX = 10;

const CENTS = 100;
const PERCENT = 100;
const PRICE_DIGITS = 8;

const usd = (value: number): number => Math.round(value * CENTS) / CENTS;
const pct = (value: number): number => Math.round(value * CENTS) / CENTS;
const share = (part: number, whole: number): number | null =>
  whole > 0 ? pct((part / whole) * PERCENT) : null;
const price = (value: number): number => Number(value.toPrecision(PRICE_DIGITS));
const iso = (epochMs: number | null | undefined): string | null =>
  epochMs == null ? null : new Date(epochMs).toISOString();

export interface DisplayRate {
  readonly currency: string;
  /** USD per one unit of `currency`; absent when no rate is cached. */
  readonly usdPerUnit: number | undefined;
}

export const overviewOutput = (
  read: { overview: OverviewView; accounts: number; lastSyncAt: number | null },
  display: DisplayRate,
) => {
  const { overview } = read;
  const total = overview.totalUsd;
  const inDisplay =
    display.usdPerUnit === undefined || display.usdPerUnit <= 0
      ? null
      : usd(total / display.usdPerUnit);
  return {
    net_worth_usd: usd(total),
    display_currency: display.currency,
    net_worth_in_display_currency: inDisplay,
    usd_per_display_currency_unit: display.usdPerUnit ?? null,
    change_24h_usd: overview.gain24h ? usd(overview.gain24h.amount) : null,
    change_24h_pct: overview.gain24h?.pct == null ? null : pct(overview.gain24h.pct),
    spot_holdings_usd: usd(overview.holdingsSubtotal),
    defi_usd: usd(overview.defiSubtotal),
    accounts: read.accounts,
    last_sync_at: iso(read.lastSyncAt),
  };
};

type PerpPosition = NonNullable<OverviewView["sections"][number]["perp"]>["positions"][number];

/** How far the mark price may move against the position before it is liquidated, in percent. */
export const distanceToLiquidationPct = (position: PerpPosition): number | null => {
  if (position.liquidationPx == null || position.size === 0) return null;
  const mark = Math.abs(position.positionValue / position.size);
  if (!(mark > 0)) return null;
  const distance =
    position.side === "long"
      ? (mark - position.liquidationPx) / mark
      : (position.liquidationPx - mark) / mark;
  return pct(distance * PERCENT);
};

export const holdingsOutput = (overview: OverviewView, limit: number) => {
  const total = overview.totalUsd;
  // An unpriced holding's value is unknown, not zero: every money field is null, as the pages show "—".
  const holdings = overview.holdings.slice(0, limit).map((holding) => {
    const priced = !holding.unpriced;
    return {
      token_id: holding.token.id ?? null,
      symbol: holding.token.symbol,
      name: holding.token.name,
      amount: holding.totalAmount ?? null,
      priced,
      unit_price_usd:
        !priced || holding.token.unitPrice === undefined ? null : price(holding.token.unitPrice),
      value_usd: priced ? usd(holding.totalValue) : null,
      share_of_net_worth_pct: priced ? share(holding.totalValue, total) : null,
      change_24h_usd: priced && holding.gain24h ? usd(holding.gain24h.amount) : null,
      change_24h_pct: !priced || holding.gain24h?.pct == null ? null : pct(holding.gain24h.pct),
      accounts: holding.sources.map((source) => source.account.label),
    };
  });
  const unpriced = overview.holdings.filter((holding) => holding.unpriced).length;
  const defi = overview.sections.flatMap((section) =>
    section.defi.map((group) => ({
      account: section.account.label,
      protocol: group.protocol,
      value_usd: usd(group.rows.reduce((sum, row) => sum + row.usdValue, 0)),
      change_24h_usd: group.gain24h ? usd(group.gain24h.amount) : null,
    })),
  );
  const perp = overview.sections.flatMap((section) => {
    if (section.perp === null) return [];
    const { equity, positions } = section.perp;
    return [
      {
        account: section.account.label,
        account_value_usd: equity ? usd(equity.accountValue) : null,
        margin_used_usd: equity ? usd(equity.totalMarginUsed) : null,
        positions: positions.map((position) => ({
          coin: position.coin,
          side: position.side,
          size: position.size,
          entry_price_usd: price(position.entryPx),
          mark_price_usd:
            position.size === 0 ? null : price(Math.abs(position.positionValue / position.size)),
          notional_usd: usd(position.positionValue),
          unrealized_pnl_usd: usd(position.unrealizedPnl),
          leverage: position.leverage ?? null,
          liquidation_price_usd:
            position.liquidationPx == null ? null : price(position.liquidationPx),
          distance_to_liquidation_pct: distanceToLiquidationPct(position),
        })),
      },
    ];
  });
  return {
    net_worth_usd: usd(total),
    holdings,
    holdings_shown: holdings.length,
    holdings_total: overview.holdings.length,
    unpriced_holdings: unpriced,
    ...(unpriced > 0
      ? {
          unpriced_note: `${unpriced} holding(s) have no price (priced: false): their value is unknown, not zero, and is not counted in net_worth_usd.`,
        }
      : {}),
    defi,
    perp,
  };
};

export const historyOutput = (range: string, series: ReadonlyArray<HistoryPoint>) => {
  const points = downsampleSeries(series, HISTORY_MAX_POINTS);
  const first = points.at(0);
  const last = points.at(-1);
  const values = points.map((point) => point.total);
  const change = first && last ? last.total - first.total : null;
  return {
    range,
    start_usd: first ? usd(first.total) : null,
    end_usd: last ? usd(last.total) : null,
    change_usd: change === null ? null : usd(change),
    change_pct:
      change === null || !first || first.total <= 0 ? null : pct((change / first.total) * PERCENT),
    min_usd: values.length === 0 ? null : usd(Math.min(...values)),
    max_usd: values.length === 0 ? null : usd(Math.max(...values)),
    points: points.map((point) => ({ at: iso(point.t), net_worth_usd: usd(point.total) })),
  };
};

/** By exact token id, else by symbol (any case); several tokens may share a symbol. */
export const tokenPriceOutput = (tokens: ReadonlyArray<TokenView>, query: string) => {
  const byId = tokens.filter((token) => token.id === query);
  const wanted = query.trim().toUpperCase();
  const matches = (
    byId.length > 0 ? byId : tokens.filter((token) => token.symbol.toUpperCase() === wanted)
  ).slice(0, TOKEN_MATCHES_MAX);
  return {
    query,
    matches: matches.map((token) => ({
      token_id: token.id,
      symbol: token.symbol,
      name: token.name,
      price_usd: token.price ? price(token.price.unitPrice) : null,
      change_24h_pct: token.price?.change24h == null ? null : pct(token.price.change24h),
      price_as_of: iso(token.price?.asOf),
      price_stale: token.price?.stale ?? null,
    })),
  };
};
