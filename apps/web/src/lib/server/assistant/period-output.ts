import { makeLocalTime } from "@folio/bot/capabilities";
import type { Reading } from "./tool-output";

// What get_period_change returns: the portfolio and each holding at two moments and the change
// between them, and optionally each day's close in between. Pure, so it is shaped and tested alone.

const CENTS = 100;
const PERCENT = 100;
const PRICE_DIGITS = 8;
const AMOUNT_DIGITS = 12;

const usd = (value: number): number => Math.round(value * CENTS) / CENTS;
const pct = (value: number): number => Math.round(value * CENTS) / CENTS;
const price = (value: number): number => Number(value.toPrecision(PRICE_DIGITS));
const amount = (value: number): number => Number(value.toPrecision(AMOUNT_DIGITS));

/** One token held at a moment, summed over every account by token id. */
export interface TokenAt {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
  readonly amount: number;
  /** Null when the token had no price: its value is unknown, not zero. */
  readonly valueUsd: number | null;
  readonly priceUsd: number | null;
}

/** The portfolio at one moment: live for "now", else as each account's last sync before it left it. */
export interface PortfolioAt {
  readonly at: number;
  readonly live: boolean;
  readonly netWorthUsd: number;
  /** False when nothing is on record for that moment: its worth is unknown, not zero. */
  readonly recorded: boolean;
  readonly tokens: ReadonlyArray<TokenAt>;
  /** The oldest sync any value comes from; null when every account is kept by hand. */
  readonly oldestSyncAt: number | null;
  /** Synced accounts with no sync at or within a week before that moment. */
  readonly missing: ReadonlyArray<string>;
}

export interface DayClose extends PortfolioAt {
  /** Whether a synced account synced that day; a day without one carries older values. */
  readonly observed: boolean;
}

const sideOf = (token: TokenAt | undefined) =>
  token === undefined
    ? null
    : {
        amount: amount(token.amount),
        price_usd: token.priceUsd === null ? null : price(token.priceUsd),
        value_usd: token.valueUsd === null ? null : usd(token.valueUsd),
      };

const changePct = (from: number | null | undefined, to: number | null | undefined) =>
  from == null || to == null || from <= 0 ? null : pct(((to - from) / from) * PERCENT);

const matches = (token: TokenAt, wanted: ReadonlyArray<string>): boolean =>
  wanted.length === 0 ||
  wanted.some(
    (query) => token.id === query || token.symbol.toUpperCase() === query.trim().toUpperCase(),
  );

const NOTE =
  "Values at a past moment are as each account's last sync at or before it recorded them, at that sync's prices; now is live, as get_holdings. value_change includes buys, sells and transfers (amount_change shows them); price_change_pct is the price alone. A token not held at one end has null there. DeFi and perp positions count in net worth but in no token.";

export const periodOutput = (
  input: {
    readonly from: PortfolioAt;
    readonly to: PortfolioAt;
    readonly tokens: ReadonlyArray<string>;
    readonly daily?: ReadonlyArray<DayClose> | undefined;
  },
  reading: Reading,
) => {
  const local = makeLocalTime(reading.timeZone);
  const { from, to, tokens: wanted } = input;
  const when = (side: PortfolioAt) =>
    side.live ? `now (${local.format(side.at)})` : local.format(side.at);
  const known = from.recorded && to.recorded;
  const absent = (side: PortfolioAt) => (side.recorded ? 0 : null);
  const byId = new Map<string, { from?: TokenAt; to?: TokenAt }>();
  for (const token of from.tokens) byId.set(token.id, { from: token });
  for (const token of to.tokens) byId.set(token.id, { ...byId.get(token.id), to: token });
  const holdings = [...byId.values()]
    .filter((pair) => {
      const token = pair.to ?? pair.from;
      return token !== undefined && matches(token, wanted);
    })
    .map((pair) => {
      const token = (pair.to ?? pair.from) as TokenAt;
      const fromValue = pair.from === undefined ? absent(from) : pair.from.valueUsd;
      const toValue = pair.to === undefined ? absent(to) : pair.to.valueUsd;
      const valueChange = fromValue === null || toValue === null ? null : toValue - fromValue;
      return {
        token_id: token.id,
        symbol: token.symbol,
        name: token.name,
        from: sideOf(pair.from),
        to: sideOf(pair.to),
        amount_change: known ? amount((pair.to?.amount ?? 0) - (pair.from?.amount ?? 0)) : null,
        value_change_usd: valueChange === null ? null : usd(valueChange),
        value_change_pct: changePct(fromValue, toValue),
        price_change_pct: changePct(pair.from?.priceUsd, pair.to?.priceUsd),
      };
    })
    .toSorted((a, b) => (b.to?.value_usd ?? 0) - (a.to?.value_usd ?? 0));
  const missing = [...new Set([...from.missing, ...to.missing])];
  const oldest = (side: PortfolioAt) =>
    side.live || side.oldestSyncAt === null ? null : local.format(side.oldestSyncAt);
  const worth = (side: PortfolioAt) => (side.recorded ? usd(side.netWorthUsd) : null);
  return {
    from: when(from),
    to: when(to),
    from_oldest_sync: oldest(from),
    ...(oldest(to) !== null && { to_oldest_sync: oldest(to) }),
    net_worth: {
      from_usd: worth(from),
      to_usd: worth(to),
      change_usd: known ? usd(to.netWorthUsd - from.netWorthUsd) : null,
      change_pct: known ? changePct(from.netWorthUsd, to.netWorthUsd) : null,
    },
    ...(!known && {
      no_record_note: `Nothing is on record at ${[from, to]
        .filter((side) => !side.recorded)
        .map(when)
        .join(
          " or ",
        )}: the history starts later, so there is no change to report over this span. Do not read the missing end as zero.`,
    }),
    note: NOTE,
    ...(missing.length > 0 && {
      missing_note: `No sync of ${missing.join(", ")} within a week before ${missing.length === 1 ? "one end" : "an end"}: those accounts count as nothing there, so the change overstates or understates by their value.`,
    }),
    holdings,
    ...(input.daily !== undefined && {
      daily_note: `Each day's close in ${reading.timeZone} (today's is now). A day with no sync (synced: false) is unknown, not unchanged.`,
      daily: input.daily.map((day) =>
        day.observed
          ? {
              day: local.dateKey(day.at),
              net_worth_usd: usd(day.netWorthUsd),
              ...(wanted.length > 0 && {
                tokens: Object.fromEntries(
                  day.tokens
                    .filter((token) => matches(token, wanted))
                    .map((token) => [token.symbol, sideOf(token)]),
                ),
              }),
            }
          : { day: local.dateKey(day.at), synced: false },
      ),
    }),
  };
};
