import { Effect, Option, Schema } from "effect";
import type { BotContext, Capability, RunContext } from "../capability";
import { RUN } from "../capability";
import type { StoreError } from "../ports";
import { MESSAGE, totalTokens } from "../types";
import { MS_PER_MINUTE, makeLocalTime } from "./local-time";

export interface BudgetConfig {
  /** Tokens the bot may spend per local day at its own pace; past them it slows down. */
  readonly dailyTokens: number;
  /** Tokens per local day at which everything stops. Defaults to 1.5 times `dailyTokens`. */
  readonly hardTokens: number;
  /** Over the daily budget, the least time between two runs the owner did not start. */
  readonly overBudgetIntervalMs: number;
  /** IANA zone whose midnight starts a new budget day. */
  readonly timeZone: string;
}

const MINUTES_PER_HOUR = 60;

export const DEFAULT_DAILY_TOKENS = 200_000;
export const DEFAULT_HARD_FACTOR = 1.5;
export const DEFAULT_OVER_BUDGET_INTERVAL_MS = 2 * MINUTES_PER_HOUR * MS_PER_MINUTE;
export const DEFAULT_BUDGET_TIME_ZONE = "UTC";
export const BUDGET_NAMESPACE = "budget";
export const BUDGET_SECTION_TITLE = "Your token budget";

/** How many of the latest runs that reached the brain make up the average run cost. */
export const RECENT_RUNS = 5;

/** How far back to look for those runs; skipped ones cost nothing and do not count. */
const RECENT_RUN_SCAN = 40;

export type BudgetState = "within budget" | "over budget" | "budget spent";

const decodeSpent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ tokens: Schema.Finite })),
);

const durationText = (ms: number): string => {
  const minutes = Math.ceil(ms / MS_PER_MINUTE);
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const rest = minutes % MINUTES_PER_HOUR;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

const count = (tokens: number): string => Math.round(tokens).toLocaleString("en-US");
const runs = (n: number): string => (n === 1 ? "1 more run" : `${n} more runs`);

interface Reading {
  readonly spent: number;
  /** Mean cost of the recent runs; undefined before any run reached the brain. */
  readonly average: number | undefined;
  readonly sampled: number;
  /** What the next run is assumed to cost: the dearer of the average and the latest run. */
  readonly estimate: number | undefined;
  readonly lastRunAt: number | undefined;
  readonly state: BudgetState;
  /** Runs the average affords before the next limit: the daily budget, or the hard one past it. */
  readonly runsLeft: number | undefined;
  readonly resetAt: number;
}

/**
 * A daily token budget the system enforces, whatever the brain would like. It never falls off a
 * cliff: past the daily budget the bot looks less often, and only the hard limit stops it.
 */
export const budget = (config: Partial<BudgetConfig> = {}): Capability => {
  const dailyTokens = config.dailyTokens ?? DEFAULT_DAILY_TOKENS;
  const hardTokens = config.hardTokens ?? DEFAULT_HARD_FACTOR * dailyTokens;
  const overBudgetIntervalMs = config.overBudgetIntervalMs ?? DEFAULT_OVER_BUDGET_INTERVAL_MS;
  const timeZone = config.timeZone ?? DEFAULT_BUDGET_TIME_ZONE;
  const local = makeLocalTime(timeZone);
  const interval = durationText(overBudgetIntervalMs);

  const spentToday = (ctx: BotContext): Effect.Effect<number, StoreError> =>
    Effect.map(ctx.doc(BUDGET_NAMESPACE, local.dateKey(ctx.now)), (doc) =>
      doc === undefined
        ? 0
        : Option.match(decodeSpent(doc.body), {
            onNone: () => 0,
            onSome: (body) => Math.max(0, body.tokens),
          }),
    );

  const read = (ctx: BotContext): Effect.Effect<Reading, StoreError> =>
    Effect.gen(function* () {
      const spent = yield* spentToday(ctx);
      const recent = (yield* ctx.runs(RECENT_RUN_SCAN))
        .filter((run) => run.status !== "skipped")
        .slice(0, RECENT_RUNS);
      const average =
        recent.length === 0
          ? undefined
          : recent.reduce((sum, run) => sum + totalTokens(run.usage), 0) / recent.length;
      // Runs get dearer as the picture grows, so the average alone promises more looks than there are.
      const latest = recent.at(0);
      const estimate =
        average === undefined || latest === undefined
          ? undefined
          : Math.max(average, totalTokens(latest.usage));
      // A run's cost is unknown until it ends, so the next one is charged in advance at the
      // estimate. Not on an untouched day: one above the hard limit would stop the bot for good.
      const projected = spent === 0 ? 0 : spent + (estimate ?? 0);
      const state: BudgetState =
        projected < dailyTokens
          ? "within budget"
          : projected < hardTokens
            ? "over budget"
            : "budget spent";
      const limit = state === "within budget" ? dailyTokens : hardTokens;
      return {
        spent,
        average,
        sampled: recent.length,
        estimate,
        lastRunAt: recent.at(0)?.startedAt,
        state,
        runsLeft:
          estimate === undefined || estimate === 0
            ? undefined
            : Math.max(0, Math.floor((limit - spent) / estimate)),
        resetAt: ctx.now + local.msUntilNextMidnight(ctx.now),
      };
    });

  const describe = (reading: Reading): string => {
    const { spent, estimate, sampled, state, runsLeft } = reading;
    const reset = local.format(reading.resetAt);
    const cost =
      estimate === undefined
        ? []
        : [
            `Your last ${sampled === 1 ? "run" : `${sampled} runs`} cost ${sampled === 1 ? "" : "up to "}${count(estimate)} tokens${sampled === 1 ? "" : " each"}.`,
          ];
    const afford = runsLeft === undefined ? "" : `, about ${runs(runsLeft)} at that cost`;
    if (state === "within budget")
      return [
        `Spent ${count(spent)} of ${count(dailyTokens)} tokens today.`,
        ...cost,
        runsLeft === undefined
          ? `The budget resets at ${reset}.`
          : `At that cost you can afford about ${runs(runsLeft)} before the budget resets at ${reset}.`,
        `Past the budget you can look at most once every ${interval}; pace yourself so you can still look when it matters.`,
      ].join(" ");
    const over =
      spent >= dailyTokens
        ? "You are over today's budget"
        : "One more run takes you over today's budget";
    if (state === "over budget")
      return [
        `Spent ${count(spent)} of ${count(dailyTokens)} tokens today.`,
        ...cost,
        `${over}: you can look at most once every ${interval} until it resets at ${reset}. Messages from your owner are still answered.`,
        `At ${count(hardTokens)} tokens everything stops until then${afford}.`,
      ].join(" ");
    return [
      `Spent ${count(spent)} of ${count(dailyTokens)} tokens today.`,
      ...cost,
      `Today's budget is spent: nothing runs until it resets at ${reset}.`,
    ].join(" ");
  };

  const status = (ctx: RunContext) =>
    Effect.gen(function* () {
      const reading = yield* read(ctx);
      const handling = new Set(ctx.trigger.events.map((event) => event.id));
      const pending = (yield* ctx.events({ status: "pending" })).filter(
        (event) => !handling.has(event.id),
      );
      const moment = local.at(ctx.now);
      return {
        state: reading.state,
        tokens_spent_today: reading.spent,
        daily_token_budget: dailyTokens,
        hard_token_limit: hardTokens,
        average_run_tokens: reading.average === undefined ? null : Math.round(reading.average),
        runs_left_at_that_cost: reading.runsLeft ?? null,
        over_budget_interval: interval,
        resets_at: local.format(reading.resetAt),
        pending_events: pending.length,
        local_time: `${moment.date} ${moment.time} (${moment.weekday}), ${timeZone}`,
      };
    });

  return {
    name: "budget",
    recall: (ctx) =>
      Effect.map(read(ctx), (reading) => [
        { title: BUDGET_SECTION_TITLE, body: describe(reading) },
      ]),
    tools: (tools, ctx) => [
      ...tools,
      {
        name: "get_my_status",
        description:
          "Your own state: whether you are within budget, tokens spent today, the daily budget and the hard limit, what your recent runs cost, how many more you can afford, when the budget resets, pending events and the local time.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: () => status(ctx),
      },
    ],
    admit: (event, ctx) =>
      Effect.gen(function* () {
        const { state, lastRunAt, resetAt } = yield* read(ctx);
        if (state === "within budget") return RUN;
        if (state === "over budget") {
          if (event.provenance === "owner" || lastRunAt === undefined) return RUN;
          const next = lastRunAt + overBudgetIntervalMs;
          return ctx.now >= next ? RUN : { _tag: "Defer", until: Math.min(next, resetAt) };
        }
        if (event.kind === MESSAGE && event.provenance === "owner")
          return {
            _tag: "Drop",
            reason: "daily token budget spent",
            reply: `My daily budget of ${dailyTokens} tokens is spent, so I cannot work on this now. It resets at 00:00 ${timeZone}, in about ${durationText(resetAt - ctx.now)}. Please write again after that.`,
          };
        return { _tag: "Defer", until: resetAt };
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
