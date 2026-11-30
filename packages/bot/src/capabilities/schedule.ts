import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import { type StoreError, ToolError } from "../ports";
import { type BotEvent, WAKE } from "../types";
import { MS_PER_MINUTE } from "./local-time";

export interface ScheduleConfig {
  /** The soonest a wake-up may be from now, so the bot cannot spin on itself. */
  readonly minIntervalMs: number;
  /** Pending wake-ups one bot may hold. */
  readonly maxPending: number;
  /** How far ahead the wake-up is that the system sets when a run leaves none. */
  readonly fallbackMs: number;
}

export const DEFAULT_MIN_INTERVAL_MS = 5 * MS_PER_MINUTE;
export const DEFAULT_MAX_PENDING_WAKES = 20;
export const DEFAULT_FALLBACK_MS = 6 * 60 * MS_PER_MINUTE;

export const DEFAULT_SCHEDULE_CONFIG: ScheduleConfig = {
  minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  maxPending: DEFAULT_MAX_PENDING_WAKES,
  fallbackMs: DEFAULT_FALLBACK_MS,
};

/** The last instant a JavaScript `Date` can hold; beyond it there is no ISO time to report. */
const MAX_EPOCH_MS = 8.64e15;

const FALLBACK_NOTE =
  "Nothing was scheduled, so the system woke you. Look around and decide when to wake next.";
const CANCEL_REASON = "cancelled by the bot";

const WakeMeArgs = Schema.Struct({
  in_minutes: Schema.optional(Schema.Finite),
  at: Schema.optional(Schema.String),
  note: Schema.NonEmptyString,
});
const CancelWakeArgs = Schema.Struct({ id: Schema.NonEmptyString });

const decodeWakeMe = Schema.decodeUnknownOption(WakeMeArgs);
const decodeCancelWake = Schema.decodeUnknownOption(CancelWakeArgs);

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const describe = (event: BotEvent) => ({
  id: event.id,
  due_at: iso(event.dueAt),
  note: event.text ?? "",
});

/** The events a run is handling are still pending in the store, but they are not future wake-ups. */
const pendingWakes = (ctx: RunContext): Effect.Effect<ReadonlyArray<BotEvent>, StoreError> =>
  Effect.map(ctx.events({ status: "pending", kind: WAKE }), (events) => {
    const handling = new Set(ctx.trigger.events.map((event) => event.id));
    return events.filter((event) => !handling.has(event.id)).toSorted((a, b) => a.dueAt - b.dueAt);
  });

/** The bot schedules itself, within limits, and the system wakes it when it forgot to. */
export const schedule = (config: Partial<ScheduleConfig> = {}): Capability => {
  const { minIntervalMs, maxPending, fallbackMs } = { ...DEFAULT_SCHEDULE_CONFIG, ...config };
  const minMinutes = minIntervalMs / MS_PER_MINUTE;

  const wakeMe = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeWakeMe(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason: "wake_me needs a non-empty note and either in_minutes (number) or at (ISO time)",
        });
      const { in_minutes: inMinutes, at, note } = parsed.value;
      if ((inMinutes === undefined) === (at === undefined))
        return yield* new ToolError({ reason: "give exactly one of in_minutes and at" });
      const asked =
        inMinutes === undefined ? Date.parse(at ?? "") : ctx.now + inMinutes * MS_PER_MINUTE;
      if (Number.isNaN(asked) || Math.abs(asked) > MAX_EPOCH_MS)
        return yield* new ToolError({ reason: "that is not a time I can wake at" });
      const pending = yield* pendingWakes(ctx);
      if (pending.length >= maxPending)
        return yield* new ToolError({
          reason: `${pending.length} wake-ups are already pending (limit ${maxPending}); cancel one first`,
        });
      const earliest = ctx.now + minIntervalMs;
      const moved = asked < earliest;
      const event = ctx.draft.insertEvent({
        kind: WAKE,
        dueAt: Math.round(moved ? earliest : asked),
        text: note,
      });
      return {
        ...describe(event),
        moved_to_minimum: moved,
        message: moved
          ? `That was sooner than the minimum of ${minMinutes} minutes, so the wake-up was moved to ${iso(event.dueAt)}.`
          : `You will wake at ${iso(event.dueAt)}.`,
      };
    });

  const cancelWake = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeCancelWake(args);
      if (Option.isNone(parsed)) return yield* new ToolError({ reason: "cancel_wake needs an id" });
      const { id } = parsed.value;
      const wake = (yield* pendingWakes(ctx)).find((event) => event.id === id);
      if (wake === undefined) return yield* new ToolError({ reason: `no pending wake-up "${id}"` });
      ctx.draft.updateEvent({ ...wake, status: "cancelled", reason: CANCEL_REASON });
      return { cancelled: describe(wake) };
    });

  return {
    name: "schedule",
    recall: (ctx) =>
      Effect.map(pendingWakes(ctx), (wakes) => [
        {
          title: "Your pending wake-ups",
          body:
            wakes.length === 0
              ? "None pending."
              : wakes
                  .map((wake) => `- ${iso(wake.dueAt)} [${wake.id}] ${wake.text ?? ""}`)
                  .join("\n"),
        },
      ]),
    tools: (tools, ctx) => [
      ...tools,
      {
        name: "wake_me",
        description: `Wake yourself up later with a note to self. Give exactly one of in_minutes and at. The soonest is ${minMinutes} minutes from now.`,
        parameters: {
          type: "object",
          properties: {
            in_minutes: { type: "number", description: "Minutes from now." },
            at: { type: "string", description: "An ISO 8601 time with a zone offset." },
            note: { type: "string", description: "What to do when you wake." },
          },
          required: ["note"],
          additionalProperties: false,
        },
        execute: (args) => wakeMe(args, ctx),
      },
      {
        name: "list_wakes",
        description: "List your pending wake-ups: id, due time and note.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: () => Effect.map(pendingWakes(ctx), (wakes) => wakes.map(describe)),
      },
      {
        name: "cancel_wake",
        description: "Cancel one pending wake-up by its id.",
        parameters: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        execute: (args) => cancelWake(args, ctx),
      },
    ],
    afterRun: (_run, ctx) =>
      Effect.gen(function* () {
        if ((yield* pendingWakes(ctx)).length > 0) return;
        ctx.draft.insertEvent({
          kind: WAKE,
          dueAt: ctx.now + fallbackMs,
          text: FALLBACK_NOTE,
          provenance: "self",
        });
      }),
  };
};
