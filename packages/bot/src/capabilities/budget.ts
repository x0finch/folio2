import { Effect, Option, Schema } from "effect";
import type { BotContext, Capability, RunContext } from "../capability";
import { RUN } from "../capability";
import type { StoreError } from "../ports";
import { MESSAGE, totalTokens } from "../types";
import { MS_PER_MINUTE, makeLocalTime } from "./local-time";

export interface BudgetConfig {
  /** Tokens the bot may spend per local day; the run that crosses the line is the last one. */
  readonly dailyTokens: number;
  /** IANA zone whose midnight starts a new budget day. */
  readonly timeZone: string;
}

export const DEFAULT_DAILY_TOKENS = 200_000;
export const DEFAULT_BUDGET_TIME_ZONE = "UTC";
export const BUDGET_NAMESPACE = "budget";

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  dailyTokens: DEFAULT_DAILY_TOKENS,
  timeZone: DEFAULT_BUDGET_TIME_ZONE,
};

const MINUTES_PER_HOUR = 60;

/** How far back to look for the last run that reached the brain; skipped ones cost nothing. */
const LAST_RUN_SCAN = 5;

const decodeSpent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ tokens: Schema.Finite })),
);

const waitText = (ms: number): string => {
  const minutes = Math.ceil(ms / MS_PER_MINUTE);
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % MINUTES_PER_HOUR} min`;
};

/** A hard daily token budget: the system stops the bot, whatever the brain would like. */
export const budget = (config: Partial<BudgetConfig> = {}): Capability => {
  const { dailyTokens, timeZone } = { ...DEFAULT_BUDGET_CONFIG, ...config };
  const local = makeLocalTime(timeZone);

  const spentToday = (ctx: BotContext): Effect.Effect<number, StoreError> =>
    Effect.map(ctx.doc(BUDGET_NAMESPACE, local.dateKey(ctx.now)), (doc) =>
      doc === undefined
        ? 0
        : Option.match(decodeSpent(doc.body), {
            onNone: () => 0,
            onSome: (body) => Math.max(0, body.tokens),
          }),
    );

  const status = (ctx: RunContext) =>
    Effect.gen(function* () {
      const spent = yield* spentToday(ctx);
      const handling = new Set(ctx.trigger.events.map((event) => event.id));
      const pending = (yield* ctx.events({ status: "pending" })).filter(
        (event) => !handling.has(event.id),
      );
      const moment = local.at(ctx.now);
      return {
        tokens_spent_today: spent,
        daily_token_limit: dailyTokens,
        tokens_left: Math.max(0, dailyTokens - spent),
        pending_events: pending.length,
        local_time: `${moment.date} ${moment.time} (${moment.weekday}), ${timeZone}`,
      };
    });

  return {
    name: "budget",
    recall: (ctx) =>
      Effect.gen(function* () {
        const spent = yield* spentToday(ctx);
        const last = (yield* ctx.runs(LAST_RUN_SCAN)).find((run) => run.status !== "skipped");
        const lastCost =
          last === undefined
            ? ""
            : ` Your last run cost ${totalTokens(last.usage).toLocaleString("en-US")} tokens.`;
        return [
          {
            title: "Your token budget",
            body: `Spent ${spent} of ${dailyTokens} tokens today; it resets at midnight ${timeZone}.${lastCost}`,
          },
        ];
      }),
    tools: (tools, ctx) => [
      ...tools,
      {
        name: "get_my_status",
        description:
          "Your own state: tokens spent today, the daily limit, tokens left, pending events and the local time.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: () => status(ctx),
      },
    ],
    admit: (event, ctx) =>
      Effect.gen(function* () {
        if ((yield* spentToday(ctx)) < dailyTokens) return RUN;
        const wait = local.msUntilNextMidnight(ctx.now);
        if (event.kind === MESSAGE && event.provenance === "owner")
          return {
            _tag: "Drop",
            reason: "daily token budget spent",
            reply: `My daily budget of ${dailyTokens} tokens is spent, so I cannot work on this now. It resets at 00:00 ${timeZone}, in about ${waitText(wait)}. Please write again after that.`,
          };
        return { _tag: "Defer", until: ctx.now + wait };
      }),
    afterRun: (run, ctx) =>
      Effect.gen(function* () {
        const tokens = (yield* spentToday(ctx)) + totalTokens(run.usage);
        yield* ctx.draft.putDoc(
          BUDGET_NAMESPACE,
          local.dateKey(ctx.now),
          JSON.stringify({ tokens }),
        );
      }),
  };
};
