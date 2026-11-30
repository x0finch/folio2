import { Effect } from "effect";
import type { Capability } from "../capability";
import { RUN, SEND } from "../capability";
import { MESSAGE } from "../types";
import { inDailyWindow, makeLocalTime, parseClockTime } from "./local-time";

export interface QuietHoursConfig {
  /** IANA zone the owner lives in. */
  readonly timeZone: string;
  /** `HH:MM`, 24-hour. Later than `end` means the quiet hours cross midnight. */
  readonly start: string;
  readonly end: string;
  /** Unprompted messages delivered per local day; more are dropped. */
  readonly maxProactivePerDay: number;
  /** Event kinds meant to run at night, never deferred. */
  readonly allowKinds: ReadonlyArray<string>;
}

export const DEFAULT_QUIET_TIME_ZONE = "UTC";
export const DEFAULT_QUIET_START = "22:00";
export const DEFAULT_QUIET_END = "07:00";
export const DEFAULT_MAX_PROACTIVE_PER_DAY = 5;
export const DEFAULT_NIGHT_KINDS: ReadonlyArray<string> = ["dream"];

export const DEFAULT_QUIET_HOURS_CONFIG: QuietHoursConfig = {
  timeZone: DEFAULT_QUIET_TIME_ZONE,
  start: DEFAULT_QUIET_START,
  end: DEFAULT_QUIET_END,
  maxProactivePerDay: DEFAULT_MAX_PROACTIVE_PER_DAY,
  allowKinds: DEFAULT_NIGHT_KINDS,
};

/** The bot respects its owner's night, and does not talk too much during the day. */
export const quietHours = (config: Partial<QuietHoursConfig> = {}): Capability => {
  const { timeZone, start, end, maxProactivePerDay, allowKinds } = {
    ...DEFAULT_QUIET_HOURS_CONFIG,
    ...config,
  };
  const local = makeLocalTime(timeZone);
  const startMinutes = parseClockTime(start);
  const endMinutes = parseClockTime(end);

  const isQuiet = (now: number): boolean =>
    inDailyWindow(local.minutesOfDay(now), startMinutes, endMinutes);
  const quietEnds = (now: number): number => now + local.msUntil(now, endMinutes);

  return {
    name: "quiet-hours",
    recall: (ctx) => {
      const moment = local.at(ctx.now);
      const quiet = isQuiet(ctx.now)
        ? `It is quiet hours now (${start}-${end}): anything you send unprompted waits until ${end}.`
        : `It is not quiet hours now (they are ${start}-${end}).`;
      return Effect.succeed([
        {
          title: "Your owner's local time",
          body: `${moment.weekday}, ${moment.date} ${moment.time} (${timeZone}). ${quiet}`,
        },
      ]);
    },
    admit: (event, ctx) => {
      if (!isQuiet(ctx.now)) return Effect.succeed(RUN);
      if (event.kind === MESSAGE && event.provenance === "owner") return Effect.succeed(RUN);
      if (allowKinds.includes(event.kind)) return Effect.succeed(RUN);
      return Effect.succeed({ _tag: "Defer", until: quietEnds(ctx.now) });
    },
    beforeSend: (message, ctx) =>
      Effect.gen(function* () {
        if (message.reply || message.system === true) return SEND;
        if (isQuiet(ctx.now)) return { _tag: "Defer", until: quietEnds(ctx.now) };
        const today = local.dateKey(ctx.now);
        const sentToday = (yield* ctx.messages({ status: "sent" })).filter(
          (sent) =>
            !sent.reply &&
            sent.system !== true &&
            sent.sentAt !== undefined &&
            local.dateKey(sent.sentAt) === today,
        );
        if (sentToday.length >= maxProactivePerDay)
          return {
            _tag: "Drop",
            reason: `daily limit of ${maxProactivePerDay} unprompted messages reached`,
          };
        return SEND;
      }),
  };
};
