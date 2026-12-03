import { Effect, Option, Schema } from "effect";
import type { Capability, Draft, Handling, RunContext } from "../capability";
import { TEXT_GOES_NOWHERE, TEXT_GOES_TO_OWNER } from "../constants";
import { type StoreError, ToolError } from "../ports";
import { type BotEvent, WAKE } from "../types";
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
}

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

const FALLBACK_NOTE =
  "No wake-up was pending, so the system woke you for a regular look around. Check whether anything needs your owner, then set a wake-up if something should happen at a known time.";

const SELF_WOKEN = "You woke yourself up. Your notes to self:";
const ON_REQUEST =
  "You woke up to do what your owner asked of you. Your notes, each with the memory that holds their request:";
const TEXT_IS_REQUESTED =
  "Your final text is what your owner asked for: it is sent to them as soon as this run ends, and it does not count as an unprompted message. Send it even when little has changed, unless the request itself is gone.";
const CANCEL_REASON = "cancelled by the bot";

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
/** `anchor` is the first occurrence: an interval counts from it, however late each one ran. */
const Repeating = Schema.Struct({ series: Schema.String, anchor: Schema.Finite, repeat: Rule });
type Repeating = typeof Repeating.Type;
/** What else a wake-up's payload may say: the memory it serves, the skill it follows, or that the system set it. */
const Link = Schema.Struct({
  memory: Schema.optional(Schema.String),
  skill: Schema.optional(Schema.String),
  routine: Schema.optional(Schema.Boolean),
});

const decodeWakeMe = Schema.decodeUnknownOption(WakeMeArgs);
const decodeCancelWake = Schema.decodeUnknownOption(CancelWakeArgs);
const decodeRepeating = Schema.decodeUnknownOption(Repeating);
const decodeLink = Schema.decodeUnknownOption(Link);

const repeatingOf = (event: BotEvent): Repeating | undefined =>
  event.kind === WAKE ? Option.getOrUndefined(decodeRepeating(event.payload)) : undefined;

const memoryOf = (event: BotEvent): string | undefined =>
  event.kind === WAKE ? Option.getOrUndefined(decodeLink(event.payload))?.memory : undefined;

const skillIdOf = (event: BotEvent): string | undefined =>
  event.kind === WAKE ? Option.getOrUndefined(decodeLink(event.payload))?.skill : undefined;

const isRoutine = (event: BotEvent): boolean =>
  event.kind === WAKE &&
  (Option.getOrUndefined(decodeLink(event.payload))?.routine === true ||
    event.text === FALLBACK_NOTE);

/** The id the brain knows a wake-up by: a repeating one is named by its series, not by each occurrence. */
const wakeId = (event: BotEvent): string => repeatingOf(event)?.series ?? event.id;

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
export const describeRepeat = (event: BotEvent, timeZone: string): string | undefined => {
  const repeating = repeatingOf(event);
  return repeating && describeRule(repeating.repeat, makeLocalTime(timeZone));
};

const describe = (event: BotEvent, local: LocalTime) => {
  const repeating = repeatingOf(event);
  const memory = memoryOf(event);
  const skill = skillIdOf(event);
  return {
    id: wakeId(event),
    due_at: local.format(event.dueAt),
    note: event.text ?? "",
    ...(repeating !== undefined && { repeats: describeRule(repeating.repeat, local) }),
    ...(memory !== undefined && { serves_memory: memory }),
    ...(skill !== undefined && { follows_skill: skill }),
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

/**
 * The bot schedules itself, within limits, and the system wakes it when it forgot to. A wake-up
 * may repeat, on an interval or on a calendar rule in the owner's zone: the next occurrence is set
 * as each one is handled, so cancelling the pending one ends the series.
 */
export const schedule = (config: Partial<ScheduleConfig> = {}): Capability => {
  const { minIntervalMs, minRepeatMs, maxPending, fallbackMs, timeZone } = {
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

  const wakeMe = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeWakeMe(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason:
            "wake_me needs a non-empty note and either in_minutes (number) or at (ISO time with an offset), or a repeat",
        });
      const { in_minutes: inMinutes, at, note, repeat, memory, skill } = parsed.value;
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
      const pending = yield* pendingWakes(ctx);
      if (pending.length >= maxPending)
        return yield* new ToolError({
          reason: `${pending.length} wake-ups are already pending (limit ${maxPending}); cancel one first`,
        });
      const earliest = ctx.now + minIntervalMs;
      const moved = asked < earliest;
      const dueAt = Math.round(moved ? earliest : asked);
      const event = ctx.draft.insertEvent({ kind: WAKE, dueAt, text: note });
      const link = {
        ...(served !== undefined && { memory: served.id }),
        ...(skillDoc !== undefined && { skill: skillDoc.key }),
      };
      const stored =
        rule === undefined && Object.keys(link).length === 0
          ? event
          : {
              ...event,
              payload: {
                ...(rule !== undefined &&
                  ({ series: event.id, anchor: dueAt, repeat: rule } satisfies Repeating)),
                ...link,
              },
            };
      if (stored !== event) ctx.draft.updateEvent(stored);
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
        ].join(" "),
      };
    });

  const cancelWake = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeCancelWake(args);
      if (Option.isNone(parsed)) return yield* new ToolError({ reason: "cancel_wake needs an id" });
      const { id } = parsed.value;
      const inSeries = (event: BotEvent) => event.id === id || repeatingOf(event)?.series === id;
      const wake = (yield* pendingWakes(ctx)).find(inSeries);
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

  /** The next occurrence of each repeating wake-up this run handled, unless the run ended it. */
  const continueSeries = (ctx: RunContext) => {
    const stop = ended.get(ctx.draft) ?? new Set<string>();
    for (const event of ctx.trigger.events) {
      const repeating = repeatingOf(event);
      if (repeating === undefined || stop.has(repeating.series)) continue;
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

  /** Sets what comes next once a wake-up is handled, so the bot never goes dark. */
  const keepAwake = (ctx: RunContext): Effect.Effect<void, StoreError> =>
    Effect.gen(function* () {
      continueSeries(ctx);
      const pending = yield* pendingWakes(ctx);
      // Any run is a look around: a routine one still pending moves on instead of piling up late.
      for (const wake of pending.filter(isRoutine))
        ctx.draft.updateEvent({ ...wake, dueAt: ctx.now + fallbackMs });
      if (pending.length > 0) return;
      ctx.draft.insertEvent({
        kind: WAKE,
        dueAt: ctx.now + fallbackMs,
        text: FALLBACK_NOTE,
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
      if (live.length === 0) {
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
        yield* keepAwake(ctx);
        return {
          _tag: "Skip",
          summary:
            paused.length > 0
              ? `${WAKE}: paused, its skill is disabled`
              : `${WAKE}: skipped ${missed.length} missed occurrence(s)`,
        } satisfies Handling;
      }
      const requested = live.some((event) => {
        const memory = memoryOf(event);
        return memory !== undefined && kept.has(memory);
      });
      const have = new Set(ctx.allTools().map((tool) => tool.name));
      const lines = live.map((event) => {
        const memory = memoryOf(event);
        const skillId = skillIdOf(event);
        const parts = [`- ${event.text ?? ""}`];
        if (memory !== undefined) {
          const held = kept.get(memory);
          parts.push(
            held === undefined
              ? `  It carries out memory ${memory}, which no longer exists: your owner deleted it, or you forgot it. Unless something newer says they still want this, cancel_wake ${wakeId(event)} and say nothing about it.`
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
      return {
        _tag: "Run",
        instruction: [
          requested ? ON_REQUEST : SELF_WOKEN,
          ...lines,
          ...skipped,
          !delivers ? TEXT_GOES_NOWHERE : requested ? TEXT_IS_REQUESTED : TEXT_GOES_TO_OWNER,
        ].join("\n"),
        deliver: delivers,
        requested: delivers && requested,
      } satisfies Handling;
    });

  return {
    name: "schedule",
    recall: (ctx) =>
      Effect.map(pendingWakes(ctx), (wakes) => [
        {
          title: WAKES_SECTION_TITLE,
          body: [
            ...ctx.trigger.events.flatMap((event) => {
              const repeating = repeatingOf(event);
              return repeating === undefined
                ? []
                : [
                    `The wake-up you are running now [${repeating.series}] repeats ${describeRule(repeating.repeat, local)}: its next time is set when this run ends, so do not set it again. To stop it, cancel_wake ${repeating.series}.`,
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
                  return `- ${local.format(wake.dueAt)} [${wakeId(wake)}]${repeats}${serves}${follows} ${wake.text ?? ""}`;
                })),
            `When none is pending, the system wakes you after ${fallbackMs / MS_PER_MINUTE / 60} h for a look around.`,
          ].join("\n"),
        },
      ]),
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
Give in_minutes or at for the first time; with a repeat and neither, the first is the rule's next time. The soonest is ${minMinutes} minutes from now. Returns the id, the time, and how it repeats.`,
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
          Effect.map(pendingWakes(ctx), (wakes) => wakes.map((wake) => describe(wake, local))),
      },
      ...(ctx.trigger.private
        ? []
        : [
            {
              name: CANCEL_WAKE,
              description:
                "Cancel a wake-up by its id. For a repeating one this ends the repetition, including from inside the run it woke you for. When your owner withdraws a standing request, forget its memory and cancel the wake-up that serves it.",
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
