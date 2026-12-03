import { type BotTool, type Capability, ToolError } from "@folio/bot";
import { Database } from "@folio/db";
import { Cause, Effect, Schema } from "effect";
import type { AppError } from "@/lib/server/errors";
import { resolveCurrency } from "@/lib/server/preferences/currency-detect";
import { displayRate } from "@/lib/server/preferences/fx";
import { forUser, type UserServices } from "@/lib/server/runtime";
import { readHistory, readOverview, readTokens } from "./portfolio-read";
import { DEFAULT_CURRENCY, DEFAULT_TIME_ZONE } from "./readiness";
import {
  HOLDINGS_DEFAULT_LIMIT,
  HOLDINGS_MAX_LIMIT,
  historyOutput,
  holdingsOutput,
  inCurrency,
  overviewOutput,
  type Reading,
  tokenPriceOutput,
} from "./tool-output";

// Read-only tools over the owner's Folio data. Each runs as the bot's own owner through the same
// handlers the pages use, so a tool can read no one else's portfolio, and none can change anything.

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
    "An ISO currency code (EUR, JPY…) or BTC / ETH to report in besides USD; default your owner's display currency.",
} as const;

const MONEY_NOTE =
  "Every money figure is in USD (*_usd) and in your owner's currency (see currency).";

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

export const folioTools = (): Capability => ({
  name: "folio-tools",
  tools: (tools, ctx) => {
    // The owner is the bot's, fixed by the kernel; nothing the model passes can change whose data is read.
    const asOwner = <A, E extends AppError>(
      effect: Effect.Effect<A, E, UserServices>,
    ): Effect.Effect<A, ToolError> =>
      forUser(ctx.owner, effect).pipe(
        // A run cut short stays cut; any other failure is the model's to work around.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            Effect.logWarning("assistant tool failed").pipe(
              Effect.annotateLogs({ owner: ctx.owner }),
              Effect.andThen(
                Effect.fail(new ToolError({ reason: "the portfolio could not be read right now" })),
              ),
            ),
        ),
      ) as Effect.Effect<A, ToolError>;

    /** A money tool: its output gets the shared currency shape. */
    const money = <A extends object, E extends AppError>(
      currency: string | undefined,
      read: (reading: Reading) => Effect.Effect<A, E, UserServices>,
    ) =>
      asOwner(
        Effect.gen(function* () {
          const reading = yield* readReading(currency);
          return inCurrency(yield* read(reading), reading);
        }),
      );

    const folio: ReadonlyArray<BotTool> = [
      {
        name: "get_overview",
        description: `Your owner's net worth now, with its 24h change, the spot and DeFi subtotals, and how fresh each account's data is (when it last synced; accounts kept by hand are valued now). ${MONEY_NOTE} Times are in your owner's zone.`,
        parameters: {
          type: "object",
          properties: { currency: CURRENCY_PARAMETER },
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.flatMap(decode(CurrencyArgs)(args), ({ currency }) =>
            money(currency, (reading) =>
              Effect.map(readOverview, (read) => overviewOutput(read, reading)),
            ),
          ),
      },
      {
        name: "get_holdings",
        description: `Your owner's holdings, largest first: per token the amount, value, share of net worth, what the holding's value did in 24h and the market price's own 24h move (a token with no price has priced: false and null values: unknown, not zero); DeFi positions per protocol and perp positions (entry, mark and liquidation price, distance to liquidation), which count in net worth but in no token's amount. ${MONEY_NOTE}`,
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
        execute: (args) =>
          Effect.flatMap(decode(HoldingsArgs)(args), ({ limit, currency }) =>
            money(currency, () =>
              Effect.map(readOverview, ({ overview, priceMoves }) =>
                holdingsOutput(overview, limit ?? HOLDINGS_DEFAULT_LIMIT, priceMoves),
              ),
            ),
          ),
      },
      {
        name: "get_history",
        description: `Your owner's net worth over a range ending now: start, end, change, low and high, and one closing point per day in their zone. ${MONEY_NOTE}`,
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
        execute: (args) =>
          Effect.flatMap(decode(HistoryArgs)(args), ({ range = DEFAULT_HISTORY_RANGE, currency }) =>
            money(currency, (reading) =>
              Effect.map(readHistory(range), (series) => historyOutput(range, series, reading)),
            ),
          ),
      },
      {
        name: "get_token_price",
        description: `The latest cached price of a token your owner holds or held, by its token id or its symbol, with the market's 24h move and when the price was taken (in your owner's zone, and how long ago). ${MONEY_NOTE}`,
        parameters: {
          type: "object",
          properties: {
            token: { type: "string", description: "A token id, or a symbol such as BTC." },
            currency: CURRENCY_PARAMETER,
          },
          required: ["token"],
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.flatMap(decode(TokenArgs)(args), ({ token, currency }) =>
            money(currency, (reading) =>
              Effect.map(readTokens, (tokens) => tokenPriceOutput(tokens, token, reading)),
            ),
          ),
      },
    ];
    return [...tools, ...folio];
  },
});
