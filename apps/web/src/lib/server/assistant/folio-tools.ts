import { type BotTool, type Capability, ToolError } from "@folio/bot";
import { endOfLocalDay, makeLocalTime, parseInstant } from "@folio/bot/capabilities";
import { Database } from "@folio/db";
import { Cause, Clock, Effect, Option, Schema } from "effect";
import type { AppError } from "@/lib/server/errors";
import { resolveCurrency } from "@/lib/server/preferences/currency-detect";
import { displayRate } from "@/lib/server/preferences/fx";
import { forUser, type UserServices } from "@/lib/server/runtime";
import { startSyncRound } from "@/lib/server/sync/round-start";
import { type DayClose, periodOutput } from "./period-output";
import {
  readHistory,
  readOverview,
  readPortfolioAt,
  readPortfolioNow,
  readTokens,
} from "./portfolio-read";
import { DEFAULT_CURRENCY, DEFAULT_TIME_ZONE } from "./readiness";
import {
  HOLDINGS_DEFAULT_LIMIT,
  HOLDINGS_MAX_LIMIT,
  historyOutput,
  holdingsOutput,
  inCurrency,
  overviewOutput,
  type Reading,
  refreshOutput,
  tokenPriceOutput,
} from "./tool-output";

// Tools over the owner's Folio data. Each runs as the bot's own owner through the same handlers the
// pages use, so a tool can read no one else's portfolio. None changes what the owner holds; the one
// that writes starts a sync, as the Sync button does.

const HISTORY_RANGES = ["7d", "30d", "1y", "all"] as const;
const DEFAULT_HISTORY_RANGE = "30d";
const TOKEN_QUERY_MAX_CHARS = 100;

const Currency = Schema.String.check(
  Schema.makeFilter((code) =>
    resolveCurrency(code.toUpperCase()).code === code.toUpperCase()
      ? undefined
      : `"${code}" is not a currency Folio supports`,
  ),
);
const CurrencyArgs = Schema.Struct({ currency: Schema.optional(Currency) });
const HoldingsArgs = Schema.Struct({
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: HOLDINGS_MAX_LIMIT })),
  ),
  currency: Schema.optional(Currency),
});
const HistoryArgs = Schema.Struct({
  range: Schema.optional(Schema.Literals(HISTORY_RANGES)),
  currency: Schema.optional(Currency),
});
const TokenArgs = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(TOKEN_QUERY_MAX_CHARS)),
  currency: Schema.optional(Currency),
});

const CURRENCY_PARAMETER = {
  type: "string",
  description:
    "An ISO currency code (EUR, JPY…) or BTC / ETH to report in besides USD; default the user's display currency.",
} as const;

const MONEY_NOTE =
  "Every money figure is in USD (*_usd) and in the user's currency (see currency).";

const STALE_NOTE =
  "A 24h figure is null, with change_24h_unknown saying why, when the data behind it is older than a day or no value from about 24 h ago is on record.";

const PERIOD_MAX_DAYS = 92;
const PERIOD_MAX_TOKENS = 20;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const RELATIVE = /^(\d+)\s*(d|h)$/i;
const PeriodArgs = Schema.Struct({
  from: Schema.String,
  to: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Array(Schema.String)),
  daily: Schema.optional(Schema.Boolean),
  currency: Schema.optional(Currency),
});

/** "7d" and "24h" count back from now; anything else is a moment `parseInstant` reads. */
const momentOf = (text: string, now: number, timeZone: string): number | string => {
  const relative = RELATIVE.exec(text.trim());
  if (relative !== null)
    return (
      now - Number(relative[1]) * (relative[2]?.toLowerCase() === "d" ? MS_PER_DAY : MS_PER_HOUR)
    );
  const at = parseInstant(text, now, makeLocalTime(timeZone));
  return typeof at === "string" ? `${at}, or a span back from now such as 7d or 24h` : at;
};

/** Each local day's close from `from`'s day to `to`'s, today's being now. */
/** Each local day's close from `from`'s day to `to`'s; the last one closes at `to` itself. */
const dayCloses = (from: number, to: number, timeZone: string) => {
  const local = makeLocalTime(timeZone);
  const days: Array<{ day: string; at: number }> = [];
  for (let day = local.dateKey(from); ; ) {
    const close = Math.min(endOfLocalDay(day, local), to);
    days.push({ day, at: close });
    if (day >= local.dateKey(to) || days.length > PERIOD_MAX_DAYS) break;
    day = local.dateKey(endOfLocalDay(day, local) + 1);
  }
  return days;
};

const REFRESH_HOLDINGS = "refresh_holdings";
const REFRESH_WAIT_DEFAULT_S = 60;
/** Leaves room in a run's time limit for reading the data and reporting after the wait. */
const REFRESH_WAIT_MAX_S = 90;
const REFRESH_POLL_MS = 3_000;
const MS_PER_SECOND = 1_000;
/** Keeps a model that refreshes in a loop off the upstreams; anything older is fetched again. */
const REFRESH_SKIP_MINUTES = 5;
const REFRESH_SKIP_MS = REFRESH_SKIP_MINUTES * 60 * MS_PER_SECOND;

const RefreshArgs = Schema.Struct({
  wait_seconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: REFRESH_WAIT_MAX_S })),
  ),
});

/** The newest price among the tokens the owner holds or held. */
const newestPrice = Effect.map(readTokens, (tokens) =>
  tokens.reduce<number | null>(
    (newest, token) =>
      token.price === undefined ? newest : Math.max(newest ?? 0, token.price.asOf),
    null,
  ),
);

/**
 * Starts a sync round and waits, within `waitMs`, for it to end and for the prices it refreshes
 * after it; returns what is known at that point.
 */
const refreshHoldings = (waitMs: number) =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const reading = yield* readReading(undefined);
    const out = yield* startSyncRound({ auto: true, skipSyncedWithinMs: REFRESH_SKIP_MS });
    const round = out.round;
    const pending = (accounts: Record<string, { status: string }>) =>
      Object.values(accounts).some((account) => account.status === "pending");
    if (round === null || !pending(round.accounts))
      return refreshOutput(
        {
          accounts: null,
          skipped: round === null ? [] : Object.values(round.accounts).map((a) => a.label),
          skipMinutes: REFRESH_SKIP_MINUTES,
          startedAt,
          pricesAsOf: yield* newestPrice,
          waitedMs: 0,
        },
        reading,
      );
    const db = yield* Database;
    let accounts = Object.values(round.accounts);
    let pricesAsOf = yield* newestPrice;
    // Prices are taken by a job queued as the round ends, so both are waited for.
    const done = () =>
      !accounts.some((account) => account.status === "pending") &&
      pricesAsOf !== null &&
      pricesAsOf >= startedAt;
    while (!done() && (yield* Clock.currentTimeMillis) - startedAt < waitMs) {
      yield* Effect.sleep(REFRESH_POLL_MS);
      const now = yield* db.syncRounds.get(round.portfolioId);
      if (Option.isSome(now) && now.value.roundId === round.roundId)
        accounts = Object.values(now.value.accounts);
      pricesAsOf = yield* newestPrice;
    }
    const endedAt = yield* Clock.currentTimeMillis;
    return refreshOutput(
      { accounts, startedAt, pricesAsOf, waitedMs: endedAt - startedAt },
      { ...reading, now: endedAt },
    );
  });

const decode =
  <A>(schema: Schema.Decoder<A>) =>
  (args: unknown): Effect.Effect<A, ToolError> =>
    Schema.decodeUnknownEffect(schema)(args ?? {}).pipe(
      Effect.mapError((issue) => new ToolError({ reason: `invalid arguments: ${issue.message}` })),
    );

/** The owner's zone, and the currency asked for (else their display currency) with its rate. */
const readReading = (asked: string | undefined) =>
  Effect.gen(function* () {
    const settings = yield* (yield* Database).assistant.settings();
    const currency = asked?.toUpperCase() ?? settings.currency ?? DEFAULT_CURRENCY;
    const reading: Reading = {
      now: Date.now(),
      timeZone: settings.timeZone ?? DEFAULT_TIME_ZONE,
      currency,
      usdPerUnit: yield* displayRate(currency),
    };
    return reading;
  });

/**
 * A tool over Folio's data, apart from who asks: it reads as whichever user it is run for. The
 * assistant runs it as its owner; the MCP endpoint runs it as the token's.
 */
export interface FolioTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly run: (args: unknown) => Effect.Effect<unknown, ToolError | AppError, UserServices>;
}

/** A money tool: its output gets the shared currency shape. */
const money = <A extends object, E extends AppError>(
  currency: string | undefined,
  read: (reading: Reading) => Effect.Effect<A, E, UserServices>,
) =>
  Effect.gen(function* () {
    const reading = yield* readReading(currency);
    return inCurrency(yield* read(reading), reading);
  });

const TOOLS: ReadonlyArray<FolioTool> = [
  {
    name: "get_overview",
    description: `The user's net worth now, with its 24h change, the spot and DeFi subtotals, and how fresh each account's data is (when it last synced; accounts kept by hand are valued now). ${STALE_NOTE} ${MONEY_NOTE} Times are in the user's zone.`,
    parameters: {
      type: "object",
      properties: { currency: CURRENCY_PARAMETER },
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(CurrencyArgs)(args), ({ currency }) =>
        money(currency, (reading) =>
          Effect.map(readOverview, (read) => overviewOutput(read, reading)),
        ),
      ),
  },
  {
    name: "get_holdings",
    description: `The user's holdings, largest first: per token the amount, value, share of net worth, what the holding's value did in 24h and the market price's own 24h move (a token with no price has priced: false and null values: unknown, not zero); perp positions (entry, mark and liquidation price, distance to liquidation); and DeFi positions per protocol, of which only the net value is known: no health factor, collateral, debt or liquidation risk. When the user asks you to watch something here you can only partly see, keep the request as it is, tell them plainly what you can check (the net value and its moves) and what you cannot, and never imply you are watching the rest. DeFi and perp count in net worth but in no token's amount. ${STALE_NOTE} ${MONEY_NOTE}`,
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: HOLDINGS_MAX_LIMIT,
          description: `How many tokens to list; default ${HOLDINGS_DEFAULT_LIMIT}.`,
        },
        currency: CURRENCY_PARAMETER,
      },
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(HoldingsArgs)(args), ({ limit, currency }) =>
        money(currency, (reading) =>
          Effect.map(readOverview, (read) =>
            holdingsOutput(read, limit ?? HOLDINGS_DEFAULT_LIMIT, reading),
          ),
        ),
      ),
  },
  {
    name: "get_history",
    description: `The user's net worth over a range: start, end, change, low and high, and one closing point per day in their zone. The change covers change_from to change_to, which is "now" only when an account synced today; otherwise it ends at the last sync, so name that span when you report it. A day with no sync has no value (synced: false), not the day before's. Nothing finer than a day exists: no hourly, intraday or overnight values. ${MONEY_NOTE}`,
    parameters: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: HISTORY_RANGES,
          description: `Default ${DEFAULT_HISTORY_RANGE}.`,
        },
        currency: CURRENCY_PARAMETER,
      },
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(HistoryArgs)(args), ({ range = DEFAULT_HISTORY_RANGE, currency }) =>
        money(currency, (reading) =>
          Effect.map(readHistory(range), (read) => historyOutput(range, read, reading)),
        ),
      ),
  },
  {
    name: "get_token_price",
    description: `The latest cached price of a token the user holds or held, by its token id or its symbol, with the market's 24h move and when the price was taken (in the user's zone, and how long ago). The 24h move is the market's rolling 24 hours; for the price at an earlier moment (as recorded at the user's syncs), use get_period_change. ${STALE_NOTE} ${MONEY_NOTE}`,
    parameters: {
      type: "object",
      properties: {
        token: { type: "string", description: "A token id, or a symbol such as BTC." },
        currency: CURRENCY_PARAMETER,
      },
      required: ["token"],
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(TokenArgs)(args), ({ token, currency }) =>
        money(currency, (reading) =>
          Effect.map(readTokens, (tokens) => tokenPriceOutput(tokens, token, reading)),
        ),
      ),
  },
  {
    name: "get_period_change",
    description: `The user's portfolio at two moments and what changed between them: net worth, and per holding the amount, price and value at each end and the change (value, percent, price alone, amount). Use it for any question about a span other than the last 24h ("this week", "since 1 November", "over the last 30 days", "what moved most"): from and to are "now", a date (YYYY-MM-DD, that day's close in the user's zone), a time with a zone offset, or a span back from now such as 7d or 24h. With daily: true it adds each day's close in between (at most ${PERIOD_MAX_DAYS} days), per holding for the tokens you name, with days that had no sync marked unknown. tokens: symbols or token ids to limit it to (at most ${PERIOD_MAX_TOKENS}); default every holding. Past values are what each account's last sync at or before that moment recorded; "now" is live, as get_holdings. Rank, average or otherwise calculate over the rows with compute. ${MONEY_NOTE}`,
    parameters: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: 'The start: "7d", "2026-11-01", an ISO time with offset.',
        },
        to: { type: "string", description: 'The end; default "now".' },
        tokens: { type: "array", items: { type: "string" } },
        daily: { type: "boolean", description: "Add each day's close in between." },
        currency: CURRENCY_PARAMETER,
      },
      required: ["from"],
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(PeriodArgs)(args), (input) =>
        Effect.flatMap(
          money(input.currency, (reading) =>
            Effect.gen(function* () {
              const refuse = (problem: string) => ({ problem });
              const now = reading.now;
              const fromAt = momentOf(input.from, now, reading.timeZone);
              const toAt = momentOf(input.to ?? "now", now, reading.timeZone);
              if (typeof fromAt === "string") return refuse(`from: ${fromAt}`);
              if (typeof toAt === "string") return refuse(`to: ${toAt}`);
              if (fromAt >= toAt) return refuse("from must be before to");
              if (toAt > now) return refuse("to is in the future");
              const tokens = input.tokens ?? [];
              if (tokens.length > PERIOD_MAX_TOKENS)
                return refuse(`at most ${PERIOD_MAX_TOKENS} tokens`);
              const days =
                input.daily === true ? dayCloses(fromAt, toAt, reading.timeZone) : undefined;
              if (days !== undefined && days.length > PERIOD_MAX_DAYS)
                return refuse(
                  `daily covers at most ${PERIOD_MAX_DAYS} days; shorten the span or leave daily out`,
                );
              const [from, to] = yield* Effect.all([
                readPortfolioAt(fromAt),
                toAt === now ? readPortfolioNow : readPortfolioAt(toAt),
              ]);
              const local = makeLocalTime(reading.timeZone);
              const daily =
                days === undefined
                  ? undefined
                  : yield* Effect.forEach(days, ({ day, at }) =>
                      Effect.map(
                        // The day that ends at `to` is `to`: one valuation, live when it is now.
                        at === toAt ? Effect.succeed(to) : readPortfolioAt(at),
                        (read): DayClose => ({
                          ...read,
                          // With only accounts kept by hand, every day is known.
                          observed: !read.recorded
                            ? false
                            : read.syncedAt.length === 0
                              ? read.oldestSyncAt === null && read.missing.length === 0
                              : read.syncedAt.some((t) => local.dateKey(t) === day),
                        }),
                      ),
                    );
              return periodOutput({ from, to, tokens, daily }, reading);
            }),
          ),
          (output) =>
            "problem" in output && typeof output.problem === "string"
              ? Effect.fail(new ToolError({ reason: output.problem }))
              : Effect.succeed(output),
        ),
      ),
  },
  {
    name: REFRESH_HOLDINGS,
    description: `Sync the user's accounts and prices, as the Sync button does, and wait for it to finish, up to wait_seconds (default ${REFRESH_WAIT_DEFAULT_S}). Use it before you report on data that is older than you can report on (a 24h figure is null, or an account's sync time or a price is hours old): refresh first, then read again and report once in this same run, saying how fresh the data is. Accounts synced in the last ${REFRESH_SKIP_MINUTES} minutes are skipped, and the answer names them. Returns what it knows and nothing more: finished or not, each account's outcome (synced, failed, needs keys, skipped, still syncing) and when the prices were last taken. If it has not finished, report on what you have and say it is not fresh; do not promise a second message.`,
    parameters: {
      type: "object",
      properties: {
        wait_seconds: {
          type: "integer",
          minimum: 0,
          maximum: REFRESH_WAIT_MAX_S,
          description: `How long to wait for the sync to finish; 0 starts it and returns at once. Default ${REFRESH_WAIT_DEFAULT_S}.`,
        },
      },
      additionalProperties: false,
    },
    run: (args) =>
      Effect.flatMap(decode(RefreshArgs)(args), ({ wait_seconds: wait }) =>
        refreshHoldings((wait ?? REFRESH_WAIT_DEFAULT_S) * MS_PER_SECOND),
      ),
  },
];

/** The tools that only read; the one left out starts a sync. */
export const FOLIO_READ_TOOLS = TOOLS.filter((tool) => tool.name !== REFRESH_HOLDINGS);

/**
 * Runs a tool as `userId`. What the tool itself refuses passes through; a run cut short stays cut;
 * any other failure is one plain line, the caller's to work around.
 */
export const runFolioTool = (
  tool: FolioTool,
  userId: string,
  args: unknown,
): Effect.Effect<unknown, ToolError> =>
  forUser(userId, tool.run(args)).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause) && !(Cause.squash(cause) instanceof ToolError),
      () =>
        Effect.logWarning("assistant tool failed").pipe(
          Effect.annotateLogs({ owner: userId, tool: tool.name }),
          Effect.andThen(
            Effect.fail(new ToolError({ reason: "the portfolio could not be read right now" })),
          ),
        ),
    ),
  ) as Effect.Effect<unknown, ToolError>;

export const folioTools = (): Capability => ({
  name: "folio-tools",
  // The owner is the bot's, fixed by the kernel; nothing the model passes can change whose data is read.
  tools: (tools, ctx) => [
    ...tools,
    ...TOOLS.map(
      (tool): BotTool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        execute: (args) => runFolioTool(tool, ctx.owner, args),
      }),
    ),
  ],
});
