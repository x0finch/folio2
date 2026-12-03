import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import { type StoreError, ToolError } from "../ports";
import { type BotEvent, WAKE } from "../types";
import { type LocalTime, MS_PER_MINUTE, makeLocalTime } from "./local-time";

export interface ScheduleConfig {
  /** The soonest a wake-up may be from now, so the bot cannot spin on itself. */
  readonly minIntervalMs: number;
  /** Pending wake-ups one bot may hold. */
  readonly maxPending: number;
  /** How far ahead the wake-up is that the system sets when a run leaves none. */
  readonly fallbackMs: number;
  /** IANA zone the times shown to the brain are written in. */
  readonly timeZone: string;
}

export const DEFAULT_MIN_INTERVAL_MS = 5 * MS_PER_MINUTE;
export const DEFAULT_MAX_PENDING_WAKES = 20;
export const DEFAULT_FALLBACK_MS = 6 * 60 * MS_PER_MINUTE;
export const DEFAULT_SCHEDULE_TIME_ZONE = "UTC";

export const DEFAULT_SCHEDULE_CONFIG: ScheduleConfig = {
  minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  maxPending: DEFAULT_MAX_PENDING_WAKES,
  fallbackMs: DEFAULT_FALLBACK_MS,
  timeZone: DEFAULT_SCHEDULE_TIME_ZONE,
};

/** The last instant a JavaScript `Date` can hold; beyond it there is no time to report. */
const MAX_EPOCH_MS = 8.64e15;

/** `Date.parse` reads a time without an offset as the host's zone, which is nobody's intent. */
const ENDS_WITH_OFFSET = /T[\d:.]+(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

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

const describe = (event: BotEvent, local: LocalTime) => ({
  id: event.id,
  due_at: local.format(event.dueAt),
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
  const { minIntervalMs, maxPending, fallbackMs, timeZone } = {
    ...DEFAULT_SCHEDULE_CONFIG,
    ...config,
  };
  const local = makeLocalTime(timeZone);
  const minMinutes = minIntervalMs / MS_PER_MINUTE;

  const wakeMe = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeWakeMe(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason:
            "wake_me needs a non-empty note and either in_minutes (number) or at (ISO time with an offset)",
        });
      const { in_minutes: inMinutes, at, note } = parsed.value;
      if ((inMinutes === undefined) === (at === undefined))
        return yield* new ToolError({ reason: "give exactly one of in_minutes and at" });
      const stamp = at?.trim() ?? "";
      const asked =
        inMinutes === undefined ? Date.parse(stamp) : ctx.now + inMinutes * MS_PER_MINUTE;
      if (Number.isNaN(asked) || Math.abs(asked) > MAX_EPOCH_MS)
        return yield* new ToolError({ reason: "that is not a time I can wake at" });
      if (inMinutes === undefined && !ENDS_WITH_OFFSET.test(stamp))
        return yield* new ToolError({
          reason: `"${stamp}" has no zone offset, so it is not clear which clock it means. Use in_minutes, or end the time with an offset such as Z or +08:00.`,
        });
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
        ...describe(event, local),
        moved_to_minimum: moved,
        message: moved
          ? `That was sooner than the minimum of ${minMinutes} minutes, so the wake-up was moved to ${local.format(event.dueAt)}.`
          : `You will wake at ${local.format(event.dueAt)}.`,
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
      return { cancelled: describe(wake, local) };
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
                  .map((wake) => `- ${local.format(wake.dueAt)} [${wake.id}] ${wake.text ?? ""}`)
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
            at: {
              type: "string",
              description:
                "An ISO 8601 time that ends with a zone offset (Z or +08:00). One without an offset is refused.",
            },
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
        execute: () =>
          Effect.map(pendingWakes(ctx), (wakes) => wakes.map((wake) => describe(wake, local))),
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
          private: false,
        });
      }),
  };
};
