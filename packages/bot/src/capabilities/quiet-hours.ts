import { Effect } from "effect";
import type { Capability } from "../capability";
import { SEND } from "../capability";
import { inDailyWindow, MS_PER_MINUTE, makeLocalTime, parseClockTime } from "./local-time";

const MINUTES_PER_DAY = 24 * 60;

export interface QuietHoursConfig {
  /** IANA zone the owner lives in. */
  readonly timeZone: string;
  /** `HH:MM`, 24-hour. Later than `end` means the quiet hours cross midnight. */
  readonly start: string;
  readonly end: string;
  /** Unprompted messages delivered per local day; more are dropped. */
  readonly maxProactivePerDay: number;
  /** Urgent messages that break through one night's quiet hours; later ones wait for the morning. */
  readonly maxUrgentPerNight: number;
}

export const DEFAULT_QUIET_TIME_ZONE = "UTC";
export const DEFAULT_QUIET_START = "22:00";
export const DEFAULT_QUIET_END = "07:00";
export const DEFAULT_MAX_PROACTIVE_PER_DAY = 5;
export const DEFAULT_MAX_URGENT_PER_NIGHT = 1;

export const DEFAULT_QUIET_HOURS_CONFIG: QuietHoursConfig = {
  timeZone: DEFAULT_QUIET_TIME_ZONE,
  start: DEFAULT_QUIET_START,
  end: DEFAULT_QUIET_END,
  maxProactivePerDay: DEFAULT_MAX_PROACTIVE_PER_DAY,
  maxUrgentPerNight: DEFAULT_MAX_URGENT_PER_NIGHT,
};

/**
 * The bot respects its owner's night, and does not talk too much during the day. It holds back
 * speech, never thought: a run is due when it is due, or the bot would be blind all night.
 */
export const quietHours = (config: Partial<QuietHoursConfig> = {}): Capability => {
  const { timeZone, start, end, maxProactivePerDay, maxUrgentPerNight } = {
    ...DEFAULT_QUIET_HOURS_CONFIG,
    ...config,
  };
  const local = makeLocalTime(timeZone);
  const startMinutes = parseClockTime(start);
  const endMinutes = parseClockTime(end);

  const isQuiet = (now: number): boolean =>
    inDailyWindow(local.minutesOfDay(now), startMinutes, endMinutes);
  const quietEnds = (now: number): number => now + local.msUntil(now, endMinutes);
  /** When the quiet hours `now` falls in began. */
  const quietBegan = (now: number): number =>
    now -
    (((local.minutesOfDay(now) - startMinutes + MINUTES_PER_DAY) % MINUTES_PER_DAY) *
      MS_PER_MINUTE +
      (now % MS_PER_MINUTE));
  const rule = [
    `You can wake and check on things at any hour, but your owner hears nothing unprompted during quiet hours: a message that does not answer them waits until ${end}, unless you mark it urgent (notify with urgent).`,
    `Urgent is only for what your owner asked to hear at once whatever the hour, or must act on before morning; never for news, a routine report or something that can wait. At most ${maxUrgentPerNight} urgent message${maxUrgentPerNight === 1 ? "" : "s"} a night break${maxUrgentPerNight === 1 ? "s" : ""} through; later ones wait for the morning.`,
    "What your owner told you decides beyond that: if they said not to be woken, mark nothing urgent; if they asked to be told at any hour, it is urgent. A report they asked for at a set time comes at that time.",
  ].join(" ");

  return {
    name: "quiet-hours",
    recall: (ctx) => {
      const moment = local.at(ctx.now);
      const quiet = isQuiet(ctx.now)
        ? `It is quiet hours now (${start}-${end}).`
        : `It is not quiet hours now (they are ${start}-${end}).`;
      return Effect.succeed([
        {
          title: "Your owner's local time",
          body: `${moment.weekday}, ${moment.date} ${moment.time} (${timeZone}). ${quiet} ${rule}`,
        },
      ]);
    },
    beforeSend: (message, ctx) =>
      Effect.gen(function* () {
        if (message.reply || message.system === true) return SEND;
        const urgent = message.urgent === true;
        if (!urgent && isQuiet(ctx.now)) return { _tag: "Defer", until: quietEnds(ctx.now) };
        const sent = yield* ctx.messages({ status: "sent" });
        if (urgent && isQuiet(ctx.now)) {
          const began = quietBegan(ctx.now);
          const brokeThrough = sent.filter(
            (other) =>
              other.urgent === true &&
              !other.reply &&
              other.system !== true &&
              other.sentAt !== undefined &&
              other.sentAt >= began,
          );
          if (brokeThrough.length >= maxUrgentPerNight)
            return { _tag: "Defer", until: quietEnds(ctx.now) };
        }
        const today = local.dateKey(ctx.now);
        const sentToday = sent.filter(
          (sent) =>
            !sent.reply &&
            sent.system !== true &&
            sent.sentAt !== undefined &&
            local.dateKey(sent.sentAt) === today,
        );
        // An urgent message counts toward the cap but is never its victim.
        if (!urgent && sentToday.length >= maxProactivePerDay)
          return {
            _tag: "Drop",
            reason: `daily limit of ${maxProactivePerDay} unprompted messages reached`,
          };
        return SEND;
      }),
  };
};
