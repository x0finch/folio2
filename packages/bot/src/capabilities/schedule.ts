import { Effect, Option, Schema } from "effect";
import type { Capability, Draft, Handling, RunContext } from "../capability";
import { CONVERSATION, LATE_NOTICE_MS, TEXT_GOES_NOWHERE, TEXT_GOES_TO_OWNER } from "../constants";
import { type StoreError, ToolError } from "../ports";
import { type BotEvent, WAKE } from "../types";
import type { Channel } from "./channels";
import { type LocalTime, MS_PER_MINUTE, makeLocalTime, parseClockTime } from "./local-time";
import { parseUntil } from "./memory";
import { parseSkill, SKILLS_NAMESPACE, type Skill } from "./skills";

export interface ScheduleConfig {
  /** The soonest a wake-up may be from now, so the bot cannot spin on itself. */
  readonly minIntervalMs: number;
  /** The shortest gap between two occurrences of a repeating wake-up. */
  readonly minRepeatMs: number;
  /** Pending wake-ups one bot may hold; a repeating one counts once. */
  readonly maxPending: number;
  /** How far ahead the wake-up is that the system sets when a run leaves none. */
  readonly fallbackMs: number;
  /** IANA zone the times shown to the brain, and a repetition's clock time, are read in. */
  readonly timeZone: string;
  /** The owner's connected channels, when the host has any: a task may deliver to one. */
  readonly channels?: ((owner: string) => Effect.Effect<ReadonlyArray<Channel>>) | undefined;
}

/** A task's channel that means the owner's default one, read when it fires. */
export const DEFAULT_CHANNEL = "default";

export const DEFAULT_MIN_INTERVAL_MS = 5 * MS_PER_MINUTE;
export const DEFAULT_MIN_REPEAT_MS = 60 * MS_PER_MINUTE;
export const DEFAULT_MAX_PENDING_WAKES = 20;
export const DEFAULT_FALLBACK_MS = 6 * 60 * MS_PER_MINUTE;
export const DEFAULT_SCHEDULE_TIME_ZONE = "UTC";

export const DEFAULT_SCHEDULE_CONFIG: ScheduleConfig = {
  minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  minRepeatMs: DEFAULT_MIN_REPEAT_MS,
  maxPending: DEFAULT_MAX_PENDING_WAKES,
  fallbackMs: DEFAULT_FALLBACK_MS,
  timeZone: DEFAULT_SCHEDULE_TIME_ZONE,
};

export const WAKE_ME = "wake_me";
export const CANCEL_WAKE = "cancel_wake";
export const WAKES_SECTION_TITLE = "Your pending wake-ups";

/** The last instant a JavaScript `Date` can hold; beyond it there is no time to report. */
const MAX_EPOCH_MS = 8.64e15;

/** `Date.parse` reads a time without an offset as the host's zone, which is nobody's intent. */
const ENDS_WITH_OFFSET = /T[\d:.]+(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const lookAroundNote = (hours: number) =>
  `This is your regular look around, which the system sets every ${hours} h whatever else is planned. Check whether anything needs your owner: data gone stale, a memory to act on, something you promised. A memory whose task your owner paused is not one to act on: its job waits for them to resume it. Set a wake-up if something should happen at a known time.`;

const SELF_WOKEN = "You woke yourself up. Your notes to self:";
const ON_REQUEST =
  "You woke up to do what your owner asked of you. Your notes, each with the memory that holds their request:";
const TEXT_IS_REQUESTED =
  "Your final text is what your owner asked for: it is sent to them as soon as this run ends, and it does not count as an unprompted message. Send it even when little has changed, unless the request itself is gone.";
const TEXT_IS_WATCH =
  'This wake-up repeats on an interval to keep watch for your owner. Your final text reaches them as a message they did not ask for at this moment: write it only when what they asked to hear about has happened (and not when you already told them of it), otherwise finish with empty text. It waits out quiet hours like any unprompted message; to break through, notify urgent as "Your owner\'s local time" allows.';
/** What a paused task means, wherever the bot sees one. */
export const PAUSED_BY_OWNER = "paused by your owner";
const PAUSED_MEANING =
  "A task paused by your owner does not run, and its job is not yours to do any other way (from a look around, or because its memory still asks for it) until they resume it; do not cancel it or set it again.";
const CANCEL_REASON = "cancelled by the bot";
export const ENDED_WITH_MEMORY = "its memory was deleted";
/** Short ids tasks go by: the brain and the owner's screen both use them. */
const TASK_PREFIX = "t";
const TASK_ID = /^t(\d+)$/;
/** Every look around the system sets goes by this one id. */
export const LOOK_AROUND_ID = "look-around";

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
type Weekday = (typeof WEEKDAYS)[number];
const LONG_WEEKDAYS: Record<string, Weekday> = {
  Sunday: "sun",
  Monday: "mon",
  Tuesday: "tue",
  Wednesday: "wed",
  Thursday: "thu",
  Friday: "fri",
  Saturday: "sat",
};
const LAST_SAFE_DAY_OF_MONTH = 28;
/** A calendar rule always matches within this many days; more means it never does. */
const MAX_DAYS_SEARCHED = 400;
const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_HALF_DAY = MINUTES_PER_DAY / 2;
/** Runs averaged to tell what a repeating wake-up would cost. */
const RECENT_RUNS_FOR_COST = 20;

const RepeatArgs = Schema.Struct({
  every_minutes: Schema.optional(Schema.Finite),
  at: Schema.optional(Schema.String),
  days: Schema.optional(Schema.Array(Schema.Literals(WEEKDAYS))),
  day_of_month: Schema.optional(Schema.Int),
  until: Schema.optional(Schema.String),
});
const WakeMeArgs = Schema.Struct({
  in_minutes: Schema.optional(Schema.Finite),
  at: Schema.optional(Schema.String),
  note: Schema.NonEmptyString,
  repeat: Schema.optional(RepeatArgs),
  memory: Schema.optional(Schema.String),
  skill: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
});
const CancelWakeArgs = Schema.Struct({ id: Schema.NonEmptyString });

/** How a repeating wake-up recurs, as it is stored on each occurrence. */
const Rule = Schema.Struct({
  everyMinutes: Schema.optional(Schema.Finite),
  /** Minutes after local midnight. */
  at: Schema.optional(Schema.Int),
  days: Schema.optional(Schema.Array(Schema.Literals(WEEKDAYS))),
  dayOfMonth: Schema.optional(Schema.Int),
  until: Schema.optional(Schema.Finite),
});
type Rule = typeof Rule.Type;
export type TaskRepeat = Rule;
/** `anchor` is the first occurrence: an interval counts from it, however late each one ran. */
const Repeating = Schema.Struct({ series: Schema.String, anchor: Schema.Finite, repeat: Rule });
type Repeating = typeof Repeating.Type;
/** What else a wake-up's payload may say: the memory it serves, the skill it follows, or that the system set it. */
const Link = Schema.Struct({
  memory: Schema.optional(Schema.String),
  skill: Schema.optional(Schema.String),
  routine: Schema.optional(Schema.Boolean),
  task: Schema.optional(Schema.String),
  /** Where the woken run's final text goes: a channel id or `DEFAULT_CHANNEL`. */
  channel: Schema.optional(Schema.String),
  /** Set while the owner has it paused: the time it was due, kept for the resume. */
  paused: Schema.optional(Schema.Struct({ dueAt: Schema.Finite })),
});
type Link = typeof Link.Type;

const decodeWakeMe = Schema.decodeUnknownOption(WakeMeArgs);
const decodeCancelWake = Schema.decodeUnknownOption(CancelWakeArgs);
const decodeRepeating = Schema.decodeUnknownOption(Repeating);
const decodeLink = Schema.decodeUnknownOption(Link);

const repeatingOf = (event: BotEvent): Repeating | undefined =>
  event.kind === WAKE ? Option.getOrUndefined(decodeRepeating(event.payload)) : undefined;

const linkOf = (event: BotEvent): Link | undefined =>
  event.kind === WAKE ? Option.getOrUndefined(decodeLink(event.payload)) : undefined;

/** The memory a wake-up carries out, if it serves one. */
export const memoryOf = (event: BotEvent): string | undefined => linkOf(event)?.memory;

const skillIdOf = (event: BotEvent): string | undefined => linkOf(event)?.skill;

const channelOf = (event: BotEvent): string | undefined => linkOf(event)?.channel;

export const isRoutine = (event: BotEvent): boolean => linkOf(event)?.routine === true;

const isPaused = (event: BotEvent): boolean => linkOf(event)?.paused !== undefined;

/**
 * The id the brain and the owner know a wake-up by: its short task id, the same for every
 * occurrence of a repeating one. One without a task id goes by its series or its own id.
 */
export const wakeId = (event: BotEvent): string => {
  const link = linkOf(event);
  if (link?.task !== undefined) return link.task;
  return link?.routine === true ? LOOK_AROUND_ID : (repeatingOf(event)?.series ?? event.id);
};

/** The next free short task id, counting every wake-up the bot ever had. */
const nextTaskId = (events: ReadonlyArray<BotEvent>): string => {
  const used = events.flatMap((event) => {
    const match = TASK_ID.exec(linkOf(event)?.task ?? "");
    return match ? [Number(match[1])] : [];
  });
  return `${TASK_PREFIX}${Math.max(0, ...used) + 1}`;
};

const clock = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** The rule in words, as the brain and the owner read it. */
const describeRule = (rule: Rule, local: LocalTime): string => {
  const until = rule.until === undefined ? "" : `, until ${local.format(rule.until)}`;
  if (rule.everyMinutes !== undefined) {
    const every = rule.everyMinutes;
    const span =
      every % MINUTES_PER_DAY === 0
        ? `${every / MINUTES_PER_DAY} day(s)`
        : every % 60 === 0
          ? `${every / 60} hour(s)`
          : `${every} minutes`;
    return `every ${span}${until}`;
  }
  const at = clock(rule.at ?? 0);
  if (rule.dayOfMonth !== undefined)
    return `on day ${rule.dayOfMonth} of each month at ${at}${until}`;
  if (rule.days !== undefined && rule.days.length > 0 && rule.days.length < WEEKDAYS.length)
    return `every ${rule.days.join(", ")} at ${at}${until}`;
  return `every day at ${at}${until}`;
};

/** That clock time of the local day `epochMs` falls in, or the next day's when it has passed. */
const nextClockTime = (local: LocalTime, epochMs: number, minutes: number): number => {
  const guess = epochMs + local.msUntil(epochMs, minutes);
  // `msUntil` is off by the shift across a clock change; the wall clock says by how much.
  let drift = minutes - local.minutesOfDay(guess);
  if (drift > MINUTES_PER_HALF_DAY) drift -= MINUTES_PER_DAY;
  if (drift < -MINUTES_PER_HALF_DAY) drift += MINUTES_PER_DAY;
  return guess + drift * MS_PER_MINUTE;
};

/** The first occurrence strictly after `after`; undefined once the rule has ended. */
const nextOccurrence = (
  rule: Rule,
  local: LocalTime,
  after: number,
  from: number,
): number | undefined => {
  let next: number | undefined;
  if (rule.everyMinutes !== undefined) {
    const step = rule.everyMinutes * MS_PER_MINUTE;
    next = from + (Math.floor(Math.max(0, after - from) / step) + 1) * step;
  } else {
    const minutes = rule.at ?? 0;
    let candidate = nextClockTime(local, after, minutes);
    for (let day = 0; day < MAX_DAYS_SEARCHED; day++) {
      const moment = local.at(candidate);
      const weekday = LONG_WEEKDAYS[moment.weekday];
      const matches =
        rule.dayOfMonth !== undefined
          ? Number(moment.date.slice(-2)) === rule.dayOfMonth
          : rule.days === undefined ||
            rule.days.length === 0 ||
            (weekday !== undefined && rule.days.includes(weekday));
      if (matches && candidate > after) {
        next = candidate;
        break;
      }
      candidate = nextClockTime(local, candidate + MS_PER_MINUTE, minutes);
    }
  }
  if (next === undefined || (rule.until !== undefined && next > rule.until)) return undefined;
  return next;
};

/** How a stored wake-up repeats, in words; undefined for a one-off. */
/** A task's repeat in words, as `wake_me` says it back. */
export const describeTaskRepeat = (repeat: TaskRepeat, timeZone: string): string =>
  describeRule(repeat, makeLocalTime(timeZone));

export const describeRepeat = (event: BotEvent, timeZone: string): string | undefined => {
  const repeating = repeatingOf(event);
  return repeating && describeRule(repeating.repeat, makeLocalTime(timeZone));
};

const describe = (event: BotEvent, local: LocalTime) => {
  const repeating = repeatingOf(event);
  const memory = memoryOf(event);
  const skill = skillIdOf(event);
  const channel = channelOf(event);
  return {
    id: wakeId(event),
    due_at: isPaused(event) ? PAUSED_BY_OWNER : local.format(event.dueAt),
    note: event.text ?? "",
    ...(repeating !== undefined && { repeats: describeRule(repeating.repeat, local) }),
    ...(memory !== undefined && { serves_memory: memory }),
    ...(skill !== undefined && { follows_skill: skill }),
    ...(channel !== undefined && { delivers_to: channel }),
  };
};

/**
 * An occurrence whose time has passed: a calendar one on a later day than it was due, an interval
 * one once the next is due. It is not replayed late (a Sunday summary on a Thursday); the series
 * goes on from its next time.
 */
const isMissed = (event: BotEvent, local: LocalTime, now: number): boolean => {
  const repeating = repeatingOf(event);
  if (repeating === undefined) return false;
  if (repeating.repeat.everyMinutes !== undefined)
    return now - event.dueAt >= repeating.repeat.everyMinutes * MS_PER_MINUTE;
  return local.dateKey(now) !== local.dateKey(event.dueAt);
};

/** The events a run is handling are still pending in the store, but they are not future wake-ups. */
const pendingWakes = (ctx: RunContext): Effect.Effect<ReadonlyArray<BotEvent>, StoreError> =>
  Effect.map(ctx.events({ status: "pending", kind: WAKE }), (events) => {
    const handling = new Set(ctx.trigger.events.map((event) => event.id));
    return events.filter((event) => !handling.has(event.id)).toSorted((a, b) => a.dueAt - b.dueAt);
  });

/** The wake-ups the bot set, without the system's look around. */
const ownWakes = (ctx: RunContext): Effect.Effect<ReadonlyArray<BotEvent>, StoreError> =>
  Effect.map(pendingWakes(ctx), (wakes) => wakes.filter((wake) => !isRoutine(wake)));

/** One wake-up as the owner's screen shows it: times in epoch ms, the repetition in words. */
export interface TaskView {
  readonly id: string;
  readonly note: string;
  /** Null while paused. */
  readonly nextAt: number | null;
  /** The stored rule, so each screen words it in its own language. */
  readonly repeats: TaskRepeat | null;
  readonly memory: string | null;
  readonly skill: string | null;
  /** A channel id or `DEFAULT_CHANNEL`; null delivers to the conversation. */
  readonly channel: string | null;
  /** The system's regular look around, not something the bot set. */
  readonly routine: boolean;
  readonly paused: boolean;
}

export const describeTask = (event: BotEvent): TaskView => ({
  id: wakeId(event),
  note: event.text ?? "",
  nextAt: isPaused(event) ? null : event.dueAt,
  repeats: repeatingOf(event)?.repeat ?? null,
  memory: memoryOf(event) ?? null,
  skill: skillIdOf(event) ?? null,
  channel: channelOf(event) ?? null,
  routine: isRoutine(event),
  paused: isPaused(event),
});

const payloadOf = (event: BotEvent): Record<string, unknown> =>
  typeof event.payload === "object" && event.payload !== null
    ? (event.payload as Record<string, unknown>)
    : {};

/** The wake-up held until the owner resumes it; it keeps the time it was due. */
export const pausedWake = (event: BotEvent): BotEvent =>
  isPaused(event)
    ? event
    : {
        ...event,
        dueAt: MAX_EPOCH_MS,
        payload: { ...payloadOf(event), paused: { dueAt: event.dueAt } },
      };

/**
 * The wake-up given back its time: the one it was due at while that is still ahead, else a
 * repeating one's next occurrence, and a one-off at once.
 */
export const resumedWake = (event: BotEvent, now: number, timeZone: string): BotEvent => {
  const held = linkOf(event)?.paused;
  if (held === undefined) return event;
  const { paused: _held, ...payload } = payloadOf(event);
  const repeating = repeatingOf(event);
  const next =
    held.dueAt > now
      ? held.dueAt
      : repeating === undefined
        ? now
        : nextOccurrence(repeating.repeat, makeLocalTime(timeZone), now, repeating.anchor);
  if (next === undefined)
    return { ...event, payload, status: "cancelled", reason: "its repetition ended while paused" };
  return { ...event, payload, dueAt: next };
};

/**
 * A one-off copy that runs at once under the same task id, as the owner asked; a repeating
 * wake-up keeps its own next time.
 */
export const wakeNow = (event: BotEvent, now: number): BotEvent => {
  const link = linkOf(event);
  return {
    ...event,
    id: `${event.id}:now@${now}`,
    provenance: "owner",
    dueAt: now,
    createdAt: now,
    status: "pending",
    attempts: 0,
    claimedAt: undefined,
    payload: {
      task: wakeId(event),
      ...(link?.memory !== undefined && { memory: link.memory }),
      ...(link?.channel !== undefined && { channel: link.channel }),
      ...(link?.routine === true && { routine: true }),
    },
  };
};

/**
 * The bot schedules itself, within limits, and the system wakes it when it forgot to. A wake-up
 * may repeat, on an interval or on a calendar rule in the owner's zone: the next occurrence is set
 * as each one is handled, so cancelling the pending one ends the series.
 */
export const schedule = (config: Partial<ScheduleConfig> = {}): Capability => {
  const { minIntervalMs, minRepeatMs, maxPending, fallbackMs, timeZone, channels } = {
    ...DEFAULT_SCHEDULE_CONFIG,
    ...config,
  };
  const local = makeLocalTime(timeZone);
  const minMinutes = minIntervalMs / MS_PER_MINUTE;
  const minRepeatMinutes = minRepeatMs / MS_PER_MINUTE;
  // A series the run handling its occurrence was told to end; keyed by the run's draft.
  const ended = new WeakMap<Draft, Set<string>>();

  const ruleOf = (repeat: typeof RepeatArgs.Type, now: number): Effect.Effect<Rule, ToolError> =>
    Effect.gen(function* () {
      const refuse = (reason: string) => new ToolError({ reason: `repeat: ${reason}` });
      const until = repeat.until === undefined ? undefined : parseUntil(repeat.until, now, local);
      if (typeof until === "string") return yield* refuse(until);
      const end = until?.expiresAt === undefined ? {} : { until: until.expiresAt };
      if ((repeat.every_minutes === undefined) === (repeat.at === undefined))
        return yield* refuse("give exactly one of every_minutes and at");
      if (repeat.every_minutes !== undefined) {
        if (repeat.days !== undefined || repeat.day_of_month !== undefined)
          return yield* refuse("days and day_of_month go with at, not with every_minutes");
        if (repeat.every_minutes < minRepeatMinutes)
          return yield* refuse(`every_minutes is at least ${minRepeatMinutes}`);
        return { everyMinutes: Math.round(repeat.every_minutes), ...end };
      }
      const at = Option.getOrUndefined(
        Option.liftThrowable(parseClockTime)(repeat.at?.trim() ?? ""),
      );
      if (at === undefined) return yield* refuse(`"${repeat.at}" is not a 24-hour HH:MM time`);
      if (repeat.days !== undefined && repeat.day_of_month !== undefined)
        return yield* refuse("give days or day_of_month, not both");
      const day = repeat.day_of_month;
      if (day !== undefined && (day < 1 || day > LAST_SAFE_DAY_OF_MONTH))
        return yield* refuse(`day_of_month is from 1 to ${LAST_SAFE_DAY_OF_MONTH}`);
      if (repeat.days !== undefined && repeat.days.length === 0)
        return yield* refuse("days needs at least one day");
      return {
        at,
        ...(repeat.days !== undefined && { days: [...new Set(repeat.days)] }),
        ...(day !== undefined && { dayOfMonth: day }),
        ...end,
      };
    });

  const connectedChannels = (ctx: RunContext) =>
    channels === undefined ? Effect.succeed([]) : channels(ctx.owner);

  /** The connected channel a task's choice names now; undefined when it names none. */
  const channelFor = (choice: string, connected: ReadonlyArray<Channel>): Channel | undefined =>
    choice === DEFAULT_CHANNEL
      ? (connected.find((channel) => channel.isDefault) ?? connected[0])
      : connected.find((channel) => channel.id === choice);

  /** The task's channel: the one named, else the one the owner wrote from; none is the conversation. */
  const deliveryOf = (named: string | undefined, ctx: RunContext) =>
    Effect.gen(function* () {
      const choice =
        named?.trim() ||
        ctx.trigger.events.find((event) => event.source !== undefined)?.source ||
        CONVERSATION;
      if (choice === CONVERSATION) return undefined;
      const connected = yield* connectedChannels(ctx);
      if (channelFor(choice, connected) !== undefined) return choice;
      return yield* new ToolError({
        reason:
          connected.length === 0
            ? "your owner has connected no channel, so the task can deliver only to this conversation; leave out channel"
            : `there is no channel "${choice}"; give one of ${[...connected.map((channel) => channel.id), DEFAULT_CHANNEL, CONVERSATION].join(", ")}`,
      });
    });

  const wakeMe = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeWakeMe(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason:
            "wake_me needs a non-empty note and either in_minutes (number) or at (ISO time with an offset), or a repeat",
        });
      const { in_minutes: inMinutes, at, note, repeat, memory, skill, channel } = parsed.value;
      const delivery = yield* deliveryOf(channel, ctx);
      const served =
        memory === undefined
          ? undefined
          : (yield* ctx.memories()).find((candidate) => candidate.id === memory.trim());
      if (memory !== undefined && served === undefined)
        return yield* new ToolError({
          reason: `there is no memory "${memory}"; remember your owner's request first, then pass the id it returns`,
        });
      const skillDoc =
        skill === undefined ? undefined : yield* ctx.doc(SKILLS_NAMESPACE, skill.trim());
      const followed = skillDoc === undefined ? undefined : parseSkill(skillDoc.body);
      if (skill !== undefined && (skillDoc === undefined || followed === undefined))
        return yield* new ToolError({
          reason: `there is no skill "${skill}"; write_skill first, then pass the id it returns`,
        });
      if (followed !== undefined && !followed.enabled)
        return yield* new ToolError({
          reason: `your owner disabled skill "${followed.name}"; ask them before scheduling it`,
        });
      const timed = inMinutes !== undefined || at !== undefined;
      if ((inMinutes !== undefined && at !== undefined) || (!timed && repeat === undefined))
        return yield* new ToolError({
          reason: "give exactly one of in_minutes and at (or neither, with a repeat)",
        });
      const rule = repeat === undefined ? undefined : yield* ruleOf(repeat, ctx.now);
      const stamp = at?.trim() ?? "";
      if (at !== undefined && !ENDS_WITH_OFFSET.test(stamp) && !Number.isNaN(Date.parse(stamp)))
        return yield* new ToolError({
          reason: `"${stamp}" has no zone offset, so it is not clear which clock it means. Use in_minutes, or end the time with an offset such as Z or +08:00.`,
        });
      const asked =
        inMinutes !== undefined
          ? ctx.now + inMinutes * MS_PER_MINUTE
          : at !== undefined
            ? Date.parse(stamp)
            : rule === undefined
              ? Number.NaN
              : (nextOccurrence(rule, local, ctx.now, ctx.now) ?? Number.NaN);
      if (Number.isNaN(asked) || Math.abs(asked) > MAX_EPOCH_MS)
        return yield* new ToolError({
          reason:
            rule !== undefined && !timed
              ? "that repetition never comes due before it ends"
              : "that is not a time I can wake at",
        });
      const pending = yield* ownWakes(ctx);
      if (pending.length >= maxPending)
        return yield* new ToolError({
          reason: `${pending.length} wake-ups are already pending (limit ${maxPending}); cancel one first`,
        });
      const earliest = ctx.now + minIntervalMs;
      const moved = asked < earliest;
      const dueAt = Math.round(moved ? earliest : asked);
      const task = nextTaskId(yield* ctx.events({ kind: WAKE }));
      const event = ctx.draft.insertEvent({ kind: WAKE, dueAt, text: note });
      const stored = {
        ...event,
        payload: {
          task,
          ...(rule !== undefined &&
            ({ series: event.id, anchor: dueAt, repeat: rule } satisfies Repeating)),
          ...(served !== undefined && { memory: served.id }),
          ...(skillDoc !== undefined && { skill: skillDoc.key }),
          ...(delivery !== undefined && { channel: delivery }),
        },
      };
      ctx.draft.updateEvent(stored);
      return {
        ...describe(stored, local),
        moved_to_minimum: moved,
        message: [
          moved
            ? `That was sooner than the minimum of ${minMinutes} minutes, so the wake-up was moved to ${local.format(dueAt)}.`
            : `You will wake at ${local.format(dueAt)}.`,
          ...(rule === undefined
            ? []
            : [
                `It repeats ${describeRule(rule, local)}; each run sets the next one, until it is cancelled.`,
              ]),
          ...(rule?.everyMinutes === undefined ? [] : [yield* cadenceNote(rule.everyMinutes, ctx)]),
          ...(delivery === undefined
            ? []
            : [
                `Each run's final answer is sent to ${delivery}; tell your owner where it arrives.`,
              ]),
        ].join(" "),
      };
    });

  /** How often an interval wake-up runs, how late it can notice, and what it spends a day. */
  const cadenceNote = (everyMinutes: number, ctx: RunContext) =>
    Effect.map(ctx.runs(RECENT_RUNS_FOR_COST), (runs) => {
      const perDay = MINUTES_PER_DAY / everyMinutes;
      const spent = runs.filter((run) => run.status === "ok" && run.private !== true);
      const average =
        spent.length === 0
          ? undefined
          : spent.reduce((sum, run) => sum + run.usage.inputTokens + run.usage.outputTokens, 0) /
            spent.length;
      return [
        `That is about ${Math.round(perDay * 10) / 10} runs a day, so something that happens is noticed up to ${everyMinutes} minutes later: tell your owner this cadence.`,
        average === undefined
          ? "Each run spends tokens from your daily budget (get_my_status)."
          : `At your recent ${Math.round(average)} tokens a run that is about ${Math.round(perDay * average)} tokens a day from your budget (get_my_status shows it); pick a longer interval if it does not fit.`,
      ].join(" ");
    });

  const cancelWake = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeCancelWake(args);
      if (Option.isNone(parsed)) return yield* new ToolError({ reason: "cancel_wake needs an id" });
      const id = parsed.value.id.trim();
      const inSeries = (event: BotEvent) =>
        wakeId(event) === id || event.id === id || repeatingOf(event)?.series === id;
      const wake = (yield* ownWakes(ctx)).find(inSeries);
      const running = ctx.trigger.events.find((event) => repeatingOf(event) && inSeries(event));
      const target = wake ?? running;
      if (target === undefined)
        return yield* new ToolError({ reason: `no pending wake-up "${id}"` });
      if (running !== undefined) {
        const series = repeatingOf(running)?.series ?? running.id;
        ended.set(ctx.draft, new Set([...(ended.get(ctx.draft) ?? []), series]));
      }
      if (wake !== undefined)
        ctx.draft.updateEvent({ ...wake, status: "cancelled", reason: CANCEL_REASON });
      return {
        cancelled: describe(target, local),
        ...(repeatingOf(target) !== undefined && {
          message: "The repetition has ended: no later occurrence will be set.",
        }),
      };
    });

  /**
   * The next occurrence of each repeating wake-up this run handled, unless the run ended it or the
   * memory it serves is gone.
   */
  const continueSeries = (ctx: RunContext, kept: ReadonlySet<string>) => {
    const stop = ended.get(ctx.draft) ?? new Set<string>();
    for (const event of ctx.trigger.events) {
      const repeating = repeatingOf(event);
      const memory = memoryOf(event);
      if (repeating === undefined || stop.has(repeating.series)) continue;
      if (memory !== undefined && !kept.has(memory)) continue;
      const next = nextOccurrence(repeating.repeat, local, ctx.now, repeating.anchor);
      if (next === undefined) continue;
      // Named by its time, so a retried run sets the same occurrence instead of a second one.
      ctx.draft.insertEvent({
        id: `${repeating.series}@${next}`,
        kind: WAKE,
        dueAt: Math.max(next, ctx.now + minIntervalMs),
        text: event.text,
        payload: event.payload,
        provenance: event.provenance,
        private: event.private === true,
      });
    }
  };

  /**
   * After every run: repeating wake-ups go on, those whose memory is gone end, and one look around
   * is always pending. It comes every `fallbackMs` after the last one, whatever else is planned or
   * runs in between: a week of pending reports must not stop anything from noticing stale data.
   */
  const keepAwake = (ctx: RunContext): Effect.Effect<void, StoreError> =>
    Effect.gen(function* () {
      const kept = new Set((yield* ctx.memories()).map((memory) => memory.id));
      continueSeries(ctx, kept);
      const pending = yield* pendingWakes(ctx);
      for (const wake of pending) {
        const memory = memoryOf(wake);
        if (memory !== undefined && !kept.has(memory))
          ctx.draft.updateEvent({ ...wake, status: "cancelled", reason: ENDED_WITH_MEMORY });
      }
      if (pending.some(isRoutine)) return;
      ctx.draft.insertEvent({
        kind: WAKE,
        dueAt: ctx.now + fallbackMs,
        text: lookAroundNote(fallbackMs / MS_PER_MINUTE / 60),
        payload: { routine: true },
        provenance: "self",
        private: false,
      });
    });

  /**
   * A wake-up's run: missed occurrences are skipped and their series goes on; one that carries out
   * the owner's request says so and delivers as an answer; one whose memory is gone says that.
   */
  const wakeHandling = (
    events: ReadonlyArray<BotEvent>,
    ctx: RunContext,
  ): Effect.Effect<Handling, StoreError> =>
    Effect.gen(function* () {
      const kept = new Map((yield* ctx.memories()).map((memory) => [memory.id, memory]));
      const written = new Map<string, Skill>(
        (yield* ctx.docs(SKILLS_NAMESPACE)).flatMap((doc) => {
          const skill = parseSkill(doc.body);
          return skill === undefined ? [] : [[doc.key, skill] as const];
        }),
      );
      const missed = events.filter((event) => isMissed(event, local, ctx.now));
      // A skill the owner disabled pauses what follows it: the series goes on, unrun, until they enable it.
      const paused = events.filter((event) => {
        const skill = skillIdOf(event);
        return skill !== undefined && written.get(skill)?.enabled === false;
      });
      const live = events.filter((event) => !missed.includes(event) && !paused.includes(event));
      // Nobody is told of a skip, so a series whose request or skill is gone ends here.
      const orphaned = missed.flatMap((event) => {
        const memory = memoryOf(event);
        const skill = skillIdOf(event);
        const series = repeatingOf(event)?.series;
        const gone =
          (memory !== undefined && !kept.has(memory)) ||
          (skill !== undefined && !written.has(skill));
        return gone && series !== undefined ? [series] : [];
      });
      ended.set(ctx.draft, new Set([...(ended.get(ctx.draft) ?? []), ...orphaned]));
      if (live.length === 0) {
        yield* keepAwake(ctx);
        return {
          _tag: "Skip",
          summary:
            paused.length > 0
              ? `${WAKE}: paused, its skill is disabled`
              : `${WAKE}: skipped ${missed.length} missed occurrence(s)`,
        } satisfies Handling;
      }
      const serves = (event: BotEvent) => {
        const memory = memoryOf(event);
        return memory !== undefined && kept.has(memory);
      };
      // An interval keeps watch; a report comes at a time of day, or once, when it was asked for.
      const watching = (event: BotEvent) => repeatingOf(event)?.repeat.everyMinutes !== undefined;
      const requested = live.some((event) => serves(event) && !watching(event));
      const watch = !requested && live.some((event) => serves(event) && watching(event));
      const have = new Set(ctx.allTools().map((tool) => tool.name));
      const lines = live.map((event) => {
        const memory = memoryOf(event);
        const skillId = skillIdOf(event);
        const late = ctx.now - event.dueAt;
        const parts = [`- ${event.text ?? ""}`];
        if (late >= LATE_NOTICE_MS)
          parts.push(
            `  [${wakeId(event)}] was due ${local.format(event.dueAt)}: this one runs ${Math.round(late / MS_PER_MINUTE)} minutes late.`,
          );
        if (memory !== undefined) {
          const held = kept.get(memory);
          parts.push(
            held === undefined
              ? `  It carried out memory ${memory}, which no longer exists: your owner deleted it, or you forgot it, so this wake-up [${wakeId(event)}] has ended with it. Unless something newer says they still want this, say nothing about it.`
              : `  Your owner's request (memory ${memory}): ${held.text}`,
          );
        }
        if (skillId !== undefined) {
          const skill = written.get(skillId);
          if (skill === undefined)
            parts.push(
              `  It follows skill ${skillId}, which no longer exists: your owner deleted it, or you did. Unless something newer says they still want this done, cancel_wake ${wakeId(event)} and say nothing about it.`,
            );
          else {
            const missing = skill.tools.filter((tool) => !have.has(tool));
            parts.push(
              `  Follow your skill [${skillId}] "${skill.name}" exactly; it is the current version, whatever earlier runs did:`,
              skill.body
                .split("\n")
                .map((line) => `  | ${line}`)
                .join("\n"),
              ...(skill.attachments.length === 0
                ? []
                : [
                    `  Its attachments (read_skill ${skillId} with attachment): ${skill.attachments.map((a) => a.name).join(", ")}.`,
                  ]),
              ...(missing.length === 0
                ? []
                : [
                    `  You lack tools it relies on: ${missing.join(", ")}. Do what you can and tell your owner what you could not do.`,
                  ]),
            );
          }
        }
        return parts.join("\n");
      });
      const skipped =
        missed.length === 0
          ? []
          : [
              `Skipped, as their day has passed: ${missed.map((event) => `${event.text ?? ""} (due ${local.format(event.dueAt)})`).join("; ")}.`,
            ];
      // An outside wake-up exists only under a closed policy, whose runs never reach the owner.
      const delivers = live[0]?.provenance !== "outside";
      const asked = live.map(channelOf).find((choice) => choice !== undefined);
      const target =
        asked === undefined || !delivers
          ? undefined
          : channelFor(asked, yield* connectedChannels(ctx));
      const destination =
        asked === undefined || !delivers
          ? []
          : target === undefined
            ? [
                `This task was set to deliver to ${asked}, which is no longer connected: your final answer goes to the in-app conversation instead. Tell your owner.`,
              ]
            : [
                `Your final answer will be sent to ${target.id} (${target.description}); do not also send it with send_to_channel.`,
              ];
      return {
        _tag: "Run",
        instruction: [
          requested || watch ? ON_REQUEST : SELF_WOKEN,
          ...lines,
          ...skipped,
          !delivers
            ? TEXT_GOES_NOWHERE
            : requested
              ? TEXT_IS_REQUESTED
              : watch
                ? TEXT_IS_WATCH
                : TEXT_GOES_TO_OWNER,
          ...destination,
        ].join("\n"),
        deliver: delivers,
        ...(target !== undefined && { deliverTo: target.id }),
        requested: delivers && requested,
        lateness: "stated",
      } satisfies Handling;
    });

  return {
    name: "schedule",
    recall: (ctx) =>
      Effect.map(pendingWakes(ctx), (pending) => {
        const wakes = pending.filter((wake) => !isRoutine(wake));
        const lookAround = pending.find(isRoutine);
        return [
          {
            title: WAKES_SECTION_TITLE,
            body: [
              ...ctx.trigger.events.flatMap((event) => {
                const repeating = repeatingOf(event);
                return repeating === undefined
                  ? []
                  : [
                      `The wake-up you are running now [${wakeId(event)}] repeats ${describeRule(repeating.repeat, local)}: its next time is set when this run ends, so do not set it again. To stop it, cancel_wake ${wakeId(event)}.`,
                    ];
              }),
              ...(wakes.length === 0
                ? ["None pending."]
                : wakes.map((wake) => {
                    const repeating = repeatingOf(wake);
                    const memory = memoryOf(wake);
                    const repeats =
                      repeating === undefined
                        ? ""
                        : ` (repeats ${describeRule(repeating.repeat, local)})`;
                    const serves = memory === undefined ? "" : ` (serves memory ${memory})`;
                    const skill = skillIdOf(wake);
                    const follows = skill === undefined ? "" : ` (follows skill ${skill})`;
                    const channel = channelOf(wake);
                    const to = channel === undefined ? "" : ` (delivers to ${channel})`;
                    const when = isPaused(wake) ? PAUSED_BY_OWNER : local.format(wake.dueAt);
                    return `- ${when} [${wakeId(wake)}]${repeats}${serves}${follows}${to} ${wake.text ?? ""}`;
                  })),
              ...(wakes.some(isPaused) ? [PAUSED_MEANING] : []),
              `Besides these, the system wakes you every ${fallbackMs / MS_PER_MINUTE / 60} h for a look around${lookAround === undefined ? "" : `; the next is ${local.format(lookAround.dueAt)}`}.`,
            ].join("\n"),
          },
        ];
      }),
    tools: (tools, ctx) => [
      ...tools,
      // A private run keeps nothing, and a wake-up's note would carry what was said into a later run.
      ...(ctx.trigger.private
        ? []
        : [
            {
              name: WAKE_ME,
              description: `Set a wake-up: at that time you run again with your note as the instruction, with every tool, and your final text reaches your owner. Use it whenever something should happen later: a check you promised, a report your owner asked for at a time, a follow-up.
For anything that recurs ("every morning", "on Sundays") pass repeat, with repeat.until when it has a known end: that one wake-up comes back on every occurrence until it is cancelled, so never re-schedule it by hand. An occurrence whose day has passed (the server was down) is skipped, not sent late. A one-off follow-up goes in a separate wake-up.
A standing job your owner asks for is three pieces, set up in the same turn: the wish in a memory (remember), how to do it in a skill (write_skill), and this wake-up for when, naming both. memory: the id of the memory that holds the request; its report then reaches them as something they asked for. skill: the id of the skill to follow; the woken run is handed its current text, so a correction to the skill changes every later occurrence. When either is gone the run is told so; while your owner has the skill disabled, its occurrences are skipped.
Write the note for a later you who remembers nothing of this run: a line on what the job is (the skill holds the steps). When your owner gave no time ("every morning"), pick a sensible one after their quiet hours and tell them which.
To keep watch for something your owner asked to hear about promptly ("tell me if…"), do not leave it to the look around, which comes only every ${fallbackMs / MS_PER_MINUTE / 60} h: set a repeating wake-up with every_minutes (at least ${minRepeatMinutes}) naming the memory, at the cadence the request needs and your budget allows, and tell them how often you check, which is how late they may hear.
Give in_minutes or at for the first time; with a repeat and neither, the first is the rule's next time. The soonest is ${minMinutes} minutes from now. Returns the id (short, such as t3: your owner sees the same id on their Tasks screen, so use it as it is), the time, and how it repeats.`,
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
                  memory: {
                    type: "string",
                    description:
                      "The id of the memory that holds the standing request this wake-up carries out.",
                  },
                  skill: {
                    type: "string",
                    description: "The id of the skill the woken run follows.",
                  },
                  ...(channels !== undefined && {
                    channel: {
                      type: "string",
                      description: `Where the woken run's final answer goes: a channel id from your channels, "${DEFAULT_CHANNEL}" for your owner's default channel at that time, or "${CONVERSATION}" for this app. Leave it out to answer where your owner asked: the channel they wrote from, else this app.`,
                    },
                  }),
                  repeat: {
                    type: "object",
                    description: `How it recurs: every_minutes (at least ${minRepeatMinutes}), or at, a 24-hour HH:MM clock time in your owner's zone, every day, or only on days, or on day_of_month.`,
                    properties: {
                      every_minutes: { type: "number" },
                      at: { type: "string", description: "HH:MM in your owner's zone." },
                      days: {
                        type: "array",
                        items: { type: "string", enum: WEEKDAYS },
                        description: "With at: only on these weekdays.",
                      },
                      day_of_month: {
                        type: "integer",
                        minimum: 1,
                        maximum: LAST_SAFE_DAY_OF_MONTH,
                        description: "With at: once a month, on this day.",
                      },
                      until: {
                        type: "string",
                        description:
                          "The last day (YYYY-MM-DD, in your owner's zone) or a time with a zone offset; leave it out to repeat until cancelled.",
                      },
                    },
                    additionalProperties: false,
                  },
                },
                required: ["note"],
                additionalProperties: false,
              },
              execute: (args: unknown) => wakeMe(args, ctx),
            },
          ]),
      {
        name: "list_wakes",
        description:
          "List your pending wake-ups: id, due time, note, how it repeats, the memory it serves and the skill it follows.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: () =>
          Effect.map(ownWakes(ctx), (wakes) => wakes.map((wake) => describe(wake, local))),
      },
      ...(ctx.trigger.private
        ? []
        : [
            {
              name: CANCEL_WAKE,
              description:
                "Cancel a wake-up by its id. For a repeating one this ends the repetition, including from inside the run it woke you for. When your owner withdraws a standing request, forget its memory: the wake-ups that serve it end with it.",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
                additionalProperties: false,
              },
              execute: (args: unknown) => cancelWake(args, ctx),
            },
          ]),
    ],
    handle: { [WAKE]: wakeHandling },
    afterRun: (_run, ctx) => keepAwake(ctx),
  };
};
