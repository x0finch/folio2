import { type BotTool, type Capability, ToolError } from "@folio/bot";
import { Database } from "@folio/db";
import { Cause, Effect, Schema } from "effect";
import type { AppError } from "@/lib/server/errors";
import { displayRate } from "@/lib/server/preferences/fx";
import { forUser, type UserServices } from "@/lib/server/runtime";
import { readHistory, readOverview, readTokens } from "./portfolio-read";
import { DEFAULT_CURRENCY } from "./readiness";
import {
  HOLDINGS_DEFAULT_LIMIT,
  HOLDINGS_MAX_LIMIT,
  historyOutput,
  holdingsOutput,
  overviewOutput,
  tokenPriceOutput,
} from "./tool-output";

// Read-only tools over the owner's Folio data. Each runs as the bot's own owner through the same
// handlers the pages use, so a tool can read no one else's portfolio, and none can change anything.

const HISTORY_RANGES = ["7d", "30d", "1y", "all"] as const;
const DEFAULT_HISTORY_RANGE = "30d";
const TOKEN_QUERY_MAX_CHARS = 100;

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false } as const;

const HoldingsArgs = Schema.Struct({
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: HOLDINGS_MAX_LIMIT })),
  ),
});
const HistoryArgs = Schema.Struct({ range: Schema.optional(Schema.Literals(HISTORY_RANGES)) });
const TokenArgs = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(TOKEN_QUERY_MAX_CHARS)),
});

const decode =
  <A>(schema: Schema.Decoder<A>) =>
  (args: unknown): Effect.Effect<A, ToolError> =>
    Schema.decodeUnknownEffect(schema)(args ?? {}).pipe(
      Effect.mapError((issue) => new ToolError({ reason: `invalid arguments: ${issue.message}` })),
    );

const readDisplayRate = Effect.gen(function* () {
  const settings = yield* (yield* Database).assistant.settings();
  const currency = settings.currency ?? DEFAULT_CURRENCY;
  return { currency, usdPerUnit: yield* displayRate(currency) };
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

    const folio: ReadonlyArray<BotTool> = [
      {
        name: "get_overview",
        description:
          "Your owner's net worth now: in USD and in their display currency, with the 24h change, the spot and DeFi subtotals, the number of accounts and when they last synced.",
        parameters: NO_ARGS,
        execute: () =>
          asOwner(
            Effect.map(
              Effect.all([readOverview, readDisplayRate], { concurrency: "unbounded" }),
              ([read, rate]) => overviewOutput(read, rate),
            ),
          ),
      },
      {
        name: "get_holdings",
        description:
          "Your owner's holdings, largest first: per token the amount, USD value, share of net worth and 24h change (a token with no price has priced: false and null values: unknown, not zero); DeFi positions per protocol; perp positions with entry, mark and liquidation price and the distance to liquidation.",
        parameters: {
          type: "object",
          properties: {
            limit: {
              type: "integer",
              minimum: 1,
              maximum: HOLDINGS_MAX_LIMIT,
              description: `How many tokens to list; default ${HOLDINGS_DEFAULT_LIMIT}.`,
            },
          },
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.flatMap(decode(HoldingsArgs)(args), ({ limit }) =>
            asOwner(
              Effect.map(readOverview, ({ overview }) =>
                holdingsOutput(overview, limit ?? HOLDINGS_DEFAULT_LIMIT),
              ),
            ),
          ),
      },
      {
        name: "get_history",
        description:
          "Your owner's net worth in USD over a range, ending now: start, end, change, low and high, and a few dozen points.",
        parameters: {
          type: "object",
          properties: {
            range: {
              type: "string",
              enum: HISTORY_RANGES,
              description: `Default ${DEFAULT_HISTORY_RANGE}.`,
            },
          },
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.flatMap(decode(HistoryArgs)(args), ({ range = DEFAULT_HISTORY_RANGE }) =>
            asOwner(Effect.map(readHistory(range), (series) => historyOutput(range, series))),
          ),
      },
      {
        name: "get_token_price",
        description:
          "The latest cached USD price and 24h change of a token your owner holds or held, by its token id or its symbol.",
        parameters: {
          type: "object",
          properties: {
            token: { type: "string", description: "A token id, or a symbol such as BTC." },
          },
          required: ["token"],
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.flatMap(decode(TokenArgs)(args), ({ token }) =>
            asOwner(Effect.map(readTokens, (tokens) => tokenPriceOutput(tokens, token))),
          ),
      },
    ];
    return [...tools, ...folio];
  },
});
