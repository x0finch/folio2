import { type LocalTime, makeLocalTime } from "@folio/bot/capabilities";
import type { HistoryPoint } from "@/lib/core/history";
import type { OverviewView, TokenView } from "@/lib/core/portfolio";

// What the assistant's tools return: compact JSON, units in every field name, amounts as numbers,
// times in the owner's zone, nothing it does not need (no account credentials, no logos). Pure, so
// it is shaped once and tested on its own.

/** Enough for a model to read a trend without spending its context on points. */
export const HISTORY_MAX_POINTS = 60;
export const HOLDINGS_DEFAULT_LIMIT = 25;
export const HOLDINGS_MAX_LIMIT = 200;
const TOKEN_MATCHES_MAX = 10;

const CENTS = 100;
const PERCENT = 100;
const PRICE_DIGITS = 8;
/** Enough for any balance, few enough that binary float noise (1.0699999999999998) is gone. */
const AMOUNT_DIGITS = 12;
/** A currency worth more than this many dollars a unit (a coin) needs more than cents. */
const COIN_LIKE_USD = 100;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
/** A 24h change is only given for data from the last day; older data would read as today's move. */
const FRESH_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE;
/**
 * A 24h change compares with the last sync at least a day old; with hourly syncs it is a day and
 * an hour old. One much older (a gap in syncing) would label a longer span as 24h.
 */
const BASELINE_SLACK_MS = 3 * MINUTES_PER_HOUR * MS_PER_MINUTE;
const USD_SUFFIX = "_usd";

const usd = (value: number): number => Math.round(value * CENTS) / CENTS;
const pct = (value: number): number => Math.round(value * CENTS) / CENTS;
const share = (part: number, whole: number): number | null =>
  whole > 0 ? pct((part / whole) * PERCENT) : null;
const price = (value: number): number => Number(value.toPrecision(PRICE_DIGITS));
const amount = (value: number): number => Number(value.toPrecision(AMOUNT_DIGITS));

/** How long ago, in the largest unit that reads naturally: "just now", "12 min", "5 h", "3 d". */
const ageText = (ms: number): string => {
  const minutes = Math.floor(Math.max(0, ms) / MS_PER_MINUTE);
  if (minutes < 1) return "just now";
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min ago`;
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  if (hours < 2 * HOURS_PER_DAY) return `${hours} h ago`;
  return `${Math.floor(hours / HOURS_PER_DAY)} d ago`;
};

const isStale = (at: number | null, now: number): boolean => at === null || now - at > FRESH_MS;

/** "Thu 3 Dec 2026, 10:12 (Europe/Berlin), 2 d ago". */
const stamp = (at: number, reading: Reading): string =>
  `${localOf(reading).format(at)}, ${ageText(reading.now - at)}`;

const NO_STALE_CHANGE = "a 24h change needs data from the last day and from about 24 h ago";

/** When and where a tool reads: the owner's zone, and the currency they want figures in. */
export interface Reading {
  readonly now: number;
  readonly timeZone: string;
  readonly currency: string;
  /** USD per one unit of `currency`; absent when no rate is cached. */
  readonly usdPerUnit: number | undefined;
}

const localOf = (reading: Reading): LocalTime => makeLocalTime(reading.timeZone);

/**
 * The one money shape every tool shares: each `<name>_usd` figure gets a `<name>_<currency>` twin,
 * and a `currency` block says which currency and at what rate. Without a rate only USD is given,
 * and the block says so.
 */
export const inCurrency = <T extends object>(output: T, reading: Reading): T => {
  const { currency, usdPerUnit } = reading;
  const code = currency.toLowerCase();
  const rate = usdPerUnit !== undefined && usdPerUnit > 0 ? usdPerUnit : undefined;
  const convert = (value: number): number => {
    const converted = value / (rate ?? 1);
    return (rate ?? 1) > COIN_LIKE_USD
      ? Number(converted.toPrecision(PRICE_DIGITS))
      : Math.round(converted * CENTS) / CENTS;
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== "object" || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      out[key] = walk(field);
      if (rate !== undefined && code !== "usd" && key.endsWith(USD_SUFFIX))
        out[`${key.slice(0, -USD_SUFFIX.length)}_${code}`] =
          typeof field === "number" ? convert(field) : field;
    }
    return out;
  };
  const block =
    currency === "USD"
      ? { code: "USD", usd_per_unit: 1 }
      : rate === undefined
        ? {
            code: currency,
            usd_per_unit: null,
            note: `No ${currency} rate is cached yet, so figures are in USD only.`,
          }
        : {
            code: currency,
            usd_per_unit: Number(rate.toPrecision(PRICE_DIGITS)),
            note: `Every *_usd figure has a *_${code} twin, converted at this rate.`,
          };
  return { currency: block, ...(walk(output) as T) };
};

export interface AccountSync {
  readonly id: string;
  readonly label: string;
  /** Kept by hand: valued from its ledger now, never synced. */
  readonly manual: boolean;
  /** When its latest snapshot was taken; null before its first sync. */
  readonly syncedAt: number | null;
  /** When the snapshot a 24h change compares with was taken; null when there is none. */
  readonly baselineAt?: number | null | undefined;
}

/** A 24h change would span much more than a day: the account has no value from about 24 h ago. */
const oldBaseline = (account: AccountSync, now: number): boolean =>
  !account.manual &&
  account.baselineAt != null &&
  now - account.baselineAt > FRESH_MS + BASELINE_SLACK_MS;

const syncedText = (account: AccountSync, reading: Reading): string =>
  account.syncedAt === null ? "never" : stamp(account.syncedAt, reading);

/**
 * Synced accounts a 24h change cannot be honest for: their data is older than a day, or their last
 * sync before 24 h ago is much older than that. Accounts kept by hand are valued now.
 */
const staleAccounts = (accounts: ReadonlyArray<AccountSync>, now: number) =>
  accounts.filter(
    (account) => !account.manual && (isStale(account.syncedAt, now) || oldBaseline(account, now)),
  );

/** Which accounts are behind, and by how much. */
const staleParts = (stale: ReadonlyArray<AccountSync>, reading: Reading): ReadonlyArray<string> =>
  stale.map((account) =>
    isStale(account.syncedAt, reading.now)
      ? `${account.label} last synced ${account.syncedAt === null ? "never" : ageText(reading.now - account.syncedAt)}`
      : `${account.label} has no value from about 24 h ago: its last sync before then is ${ageText(reading.now - (account.baselineAt ?? reading.now))}`,
  );

/** Why a 24h change is left out, in one sentence whatever the number of causes. */
const unknownBecause = (causes: ReadonlyArray<string>): string =>
  `Not given, as ${NO_STALE_CHANGE}: ${causes.join("; ")}. refresh_holdings syncs and waits for fresh data; get_period_change compares any two times from the stored history.`;

const NO_VALUE_A_DAY_AGO =
  "Not given: no value from about 24 h ago is on record to compare with. get_period_change compares any two times from the stored history.";

const staleReason = (stale: ReadonlyArray<AccountSync>, reading: Reading): string =>
  unknownBecause(staleParts(stale, reading));

/** How fresh each synced account is, oldest first, so a stale one is never hidden by a live one. */
const syncOutput = (accounts: ReadonlyArray<AccountSync>, reading: Reading) => {
  const synced = accounts
    .filter((account) => !account.manual)
    .toSorted((a, b) => (a.syncedAt ?? 0) - (b.syncedAt ?? 0));
  const oldest = synced.at(0);
  return {
    oldest_synced: oldest === undefined ? null : syncedText(oldest, reading),
    accounts: [
      ...synced.map((account) => ({
        account: account.label,
        synced: syncedText(account, reading),
      })),
      ...accounts
        .filter((account) => account.manual)
        .map((account) => ({ account: account.label, synced: "kept by hand, valued now" })),
    ],
  };
};

export const overviewOutput = (
  read: { overview: OverviewView; accounts: ReadonlyArray<AccountSync> },
  reading: Reading,
) => {
  const { overview } = read;
  const stale = staleAccounts(read.accounts, reading.now);
  const gain = stale.length === 0 ? overview.gain24h : null;
  return {
    as_of: localOf(reading).format(reading.now),
    net_worth_usd: usd(overview.totalUsd),
    net_worth_change_24h_usd: gain ? usd(gain.amount) : null,
    net_worth_change_24h_pct: gain?.pct == null ? null : pct(gain.pct),
    ...(stale.length > 0
      ? { change_24h_unknown: staleReason(stale, reading) }
      : gain == null && { change_24h_unknown: NO_VALUE_A_DAY_AGO }),
    spot_holdings_usd: usd(overview.holdingsSubtotal),
    defi_usd: usd(overview.defiSubtotal),
    accounts: read.accounts.length,
    sync: syncOutput(read.accounts, reading),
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

const HOLDINGS_NOTE =
  "Token rows are wallet and exchange balances. DeFi positions are under defi and perp accounts under perp: both count in net worth but in no token's amount. value_change_24h is what the holding's worth did since the last sync at least 24 h ago (given only when that sync is from about 24 h ago), buys and sells included; price_change_24h_pct is the market price's own move, as get_token_price reports it. A 24h figure is null, with change_24h_unknown saying why, when the data behind it is older than a day or there is no value from about 24 h ago. For any other span, get_period_change.";

/** What Folio reads of a DeFi position: its net value only. */
const DEFI_NOT_KNOWN =
  "Only the net value is known: not the health factor, collateral, debt, liquidation threshold or the assets inside.";

/** A token's market move, and when its price was taken. */
export interface PriceMove {
  readonly change24h: number;
  readonly asOf: number;
}

/** `prices` gives each token's market move, by token id, so a row reports the same one as get_token_price. */
export const holdingsOutput = (
  read: {
    overview: OverviewView;
    accounts: ReadonlyArray<AccountSync>;
    priceMoves?: ReadonlyMap<string, PriceMove>;
  },
  limit: number,
  reading: Reading,
) => {
  const { overview } = read;
  const prices = read.priceMoves ?? new Map<string, PriceMove>();
  const total = overview.totalUsd;
  const behind = new Map(
    staleAccounts(read.accounts, reading.now).map((account) => [account.id, account]),
  );
  const staleOf = (accountIds: ReadonlyArray<string>) =>
    accountIds.flatMap((id) => {
      const account = behind.get(id);
      return account === undefined ? [] : [account];
    });
  // An unpriced holding's value is unknown, not zero: every money field is null, as the pages show "—".
  const holdings = overview.holdings.slice(0, limit).map((holding) => {
    const priced = !holding.unpriced;
    const found = holding.token.id == null ? undefined : prices.get(holding.token.id);
    const stale = staleOf(holding.sources.map((source) => source.account.id));
    const oldPrice = found !== undefined && isStale(found.asOf, reading.now);
    const gain = stale.length === 0 ? holding.gain24h : null;
    const why = [
      ...staleParts(stale, reading),
      ...(oldPrice && found ? [`the price is from ${stamp(found.asOf, reading)}`] : []),
    ];
    return {
      token_id: holding.token.id ?? null,
      symbol: holding.token.symbol,
      name: holding.token.name,
      amount: holding.totalAmount == null ? null : amount(holding.totalAmount),
      priced,
      unit_price_usd:
        !priced || holding.token.unitPrice === undefined ? null : price(holding.token.unitPrice),
      value_usd: priced ? usd(holding.totalValue) : null,
      share_of_net_worth_pct: priced ? share(holding.totalValue, total) : null,
      value_change_24h_usd: priced && gain ? usd(gain.amount) : null,
      value_change_24h_pct: !priced || gain?.pct == null ? null : pct(gain.pct),
      price_change_24h_pct: found === undefined || oldPrice ? null : pct(found.change24h),
      ...(why.length > 0
        ? { change_24h_unknown: unknownBecause(why) }
        : priced && gain == null && { change_24h_unknown: NO_VALUE_A_DAY_AGO }),
      accounts: holding.sources.map((source) => source.account.label),
    };
  });
  const unpriced = overview.holdings.filter((holding) => holding.unpriced).length;
  const defi = overview.sections.flatMap((section) => {
    const stale = staleOf([section.account.id]);
    return section.defi.map((group) => ({
      account: section.account.label,
      protocol: group.protocol,
      value_usd: usd(group.rows.reduce((sum, row) => sum + row.usdValue, 0)),
      value_change_24h_usd: stale.length === 0 && group.gain24h ? usd(group.gain24h.amount) : null,
      ...(stale.length > 0 && { change_24h_unknown: staleReason(stale, reading) }),
      not_known: DEFI_NOT_KNOWN,
    }));
  });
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
          size: amount(position.size),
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
    note: HOLDINGS_NOTE,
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

/** At most `max` items spread evenly, the first and the last kept. */
const thinEvenly = <A>(items: ReadonlyArray<A>, max: number): ReadonlyArray<A> => {
  if (items.length <= max) return items;
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)] as A);
};

/**
 * One point per local day, the day's last; the series' own last point stays as it is, since it
 * is the live total. A day on which no synced account was observed has no value: the curve only
 * carries the last one forward, which would read as a calm market. Days beyond the cap are thinned
 * evenly.
 */
export const historyOutput = (
  range: string,
  read: {
    series: ReadonlyArray<HistoryPoint>;
    /** When a synced account was observed; undefined when every account is valued now. */
    observedAt?: ReadonlyArray<number> | undefined;
  },
  reading: Reading,
) => {
  const local = localOf(reading);
  const byDay = new Map<string, HistoryPoint>();
  const sorted = read.series.toSorted((a, b) => a.t - b.t);
  for (const point of sorted) byDay.set(local.dateKey(point.t), point);
  const observedDays =
    read.observedAt === undefined ? undefined : new Set(read.observedAt.map(local.dateKey));
  const observed = (point: HistoryPoint) =>
    observedDays === undefined || observedDays.has(local.dateKey(point.t));
  const daily = [...byDay.values()];
  const points = thinEvenly(daily, HISTORY_MAX_POINTS);
  // The change runs from the window's first point, which a day's close would hide.
  const first = sorted.at(0);
  const last = sorted.at(-1);
  const values = daily.filter(observed).map((point) => point.total);
  // Balances are known only up to the last sync: the change ends there, not at the live total.
  const lastSync =
    read.observedAt === undefined || read.observedAt.length === 0
      ? undefined
      : Math.max(...read.observedAt);
  const changeEnd =
    last === undefined || lastSync === undefined || observed(last)
      ? last
      : sorted.filter((point) => point.t <= lastSync).at(-1);
  const change = first && changeEnd && changeEnd.t > first.t ? changeEnd.total - first.total : null;
  const unobserved = daily.filter((point) => !observed(point)).length;
  return {
    range,
    start_usd: first ? usd(first.total) : null,
    end_usd: last ? usd(last.total) : null,
    change_usd: change === null ? null : usd(change),
    change_pct:
      change === null || !first || first.total <= 0 ? null : pct((change / first.total) * PERCENT),
    change_from: change === null || !first ? null : stamp(first.t, reading),
    change_to:
      change === null || !changeEnd
        ? null
        : changeEnd === last
          ? "now"
          : `${stamp(changeEnd.t, reading)} (the last sync)`,
    min_usd: values.length === 0 ? null : usd(Math.min(...values)),
    max_usd: values.length === 0 ? null : usd(Math.max(...values)),
    note: `One point per day in ${reading.timeZone}, the day's closing value; the last is now. Nothing finer than a day exists: no hourly or overnight values.${unobserved > 0 ? ` ${unobserved} day(s) had no sync (synced: false): their value is unknown, not unchanged.` : ""}`,
    ...(last &&
      !observed(last) && {
        end_note:
          "No account synced today: end_usd is the last synced balances valued at the latest cached prices, and change_usd runs only from change_from to change_to, not over the whole range. Say which span it covers.",
      }),
    points: points.map((point) =>
      observed(point)
        ? { day: local.dateKey(point.t), net_worth_usd: usd(point.total) }
        : { day: local.dateKey(point.t), net_worth_usd: null, synced: false },
    ),
  };
};

/** By exact token id, else by symbol (any case); several tokens may share a symbol. */
export const tokenPriceOutput = (
  tokens: ReadonlyArray<TokenView>,
  query: string,
  reading: Reading,
) => {
  const byId = tokens.filter((token) => token.id === query);
  const wanted = query.trim().toUpperCase();
  const matches = (
    byId.length > 0 ? byId : tokens.filter((token) => token.symbol.toUpperCase() === wanted)
  ).slice(0, TOKEN_MATCHES_MAX);
  return {
    query,
    matches: matches.map((token) => {
      const old = token.price !== undefined && isStale(token.price.asOf, reading.now);
      return {
        token_id: token.id,
        symbol: token.symbol,
        name: token.name,
        price_usd: token.price ? price(token.price.unitPrice) : null,
        price_change_24h_pct:
          old || token.price?.change24h == null ? null : pct(token.price.change24h),
        price_as_of: token.price === undefined ? null : stamp(token.price.asOf, reading),
        ...(old &&
          token.price !== undefined && {
            change_24h_unknown: unknownBecause([
              `the price is from ${stamp(token.price.asOf, reading)}`,
            ]),
          }),
        ...(token.price === undefined && {
          price_unknown:
            "No market price is cached for this token. get_holdings has the price its account last synced at.",
        }),
      };
    }),
  };
};

const ACCOUNT_OUTCOMES: Record<string, string> = {
  pending: "still syncing",
  synced: "synced",
  failed: "failed",
  "needs-keys": "needs keys",
  skipped: "skipped",
};

export interface RefreshState {
  /** Null when nothing could be synced. */
  readonly accounts: ReadonlyArray<{ readonly label: string; readonly status: string }> | null;
  /** With nothing synced: the accounts left alone because they synced within `skipMinutes`. */
  readonly skipped?: ReadonlyArray<string>;
  readonly skipMinutes?: number;
  readonly startedAt: number;
  readonly pricesAsOf: number | null;
  readonly waitedMs: number;
}

/** What a refresh knows when it returns, and nothing more: "started" is never "synced". */
export const refreshOutput = (state: RefreshState, reading: Reading) => {
  const prices = state.pricesAsOf === null ? null : stamp(state.pricesAsOf, reading);
  const pricesRefreshed = state.pricesAsOf !== null && state.pricesAsOf >= state.startedAt;
  if (state.accounts === null)
    return {
      finished: false,
      accounts: (state.skipped ?? []).map((account) => ({ account, outcome: "skipped" })),
      prices_as_of: prices,
      prices_refreshed: false,
      message:
        state.skipped !== undefined && state.skipped.length > 0
          ? `Nothing was synced: ${state.skipped.join(", ")} synced within the last ${state.skipMinutes} minutes, so the data is already that fresh. Read it and report; get_overview has each account's sync time.`
          : "Nothing was synced: there is no account that can sync. Report on what you have and say how old it is.",
    };
  const accounts = state.accounts.map((account) => ({
    account: account.label,
    outcome: ACCOUNT_OUTCOMES[account.status] ?? account.status,
  }));
  const finished = accounts.every((account) => account.outcome !== "still syncing");
  const stale = accounts.filter(
    (account) => account.outcome !== "synced" && account.outcome !== "skipped",
  );
  const waited = Math.round(state.waitedMs / 1000);
  const priceLine = pricesRefreshed
    ? "Prices were refreshed."
    : "Prices were not refreshed yet: they are as old as prices_as_of.";
  return {
    finished,
    waited_seconds: waited,
    accounts,
    prices_as_of: prices,
    prices_refreshed: pricesRefreshed,
    message: !finished
      ? `The sync had not finished after ${waited} s; it goes on in the background. ${priceLine} Report on what you have, saying it may be old, and do not promise a second message.`
      : stale.length === 0
        ? `The sync finished. ${priceLine} Read the data again before you report.`
        : `The sync finished, but ${stale.map((account) => `${account.account}: ${account.outcome}`).join(", ")}, so those figures are as old as before. ${priceLine} Read the data again and say which parts are fresh.`,
  };
};
