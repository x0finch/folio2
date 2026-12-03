// How a task repeats, as the Tasks tab words it: the server keeps the rule, each language words it.

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
type Weekday = (typeof WEEKDAYS)[number];

export interface RepeatRule {
  readonly everyMinutes?: number;
  readonly at?: number;
  readonly days?: ReadonlyArray<Weekday>;
  readonly dayOfMonth?: number;
  readonly until?: number;
}

export type RepeatShape =
  | { readonly kind: "once" }
  | { readonly kind: "everyMinutes" | "everyHours" | "everyDays"; readonly count: number }
  | { readonly kind: "monthly"; readonly day: number; readonly time: string }
  | { readonly kind: "weekly"; readonly days: ReadonlyArray<number>; readonly time: string }
  | { readonly kind: "daily"; readonly time: string };

const pad = (value: number) => String(value).padStart(2, "0");

/** `HH:MM` of a rule's minutes after local midnight. */
const clockOf = (minutes: number): string =>
  `${pad(Math.floor(minutes / MINUTES_PER_HOUR))}:${pad(minutes % MINUTES_PER_HOUR)}`;

/** A UTC instant on each weekday (4 Jan 2026 was a Sunday), for the browser to name the day. */
export const weekdayInstant = (day: number): number => Date.UTC(2026, 0, 4 + day);

export const repeatShape = (rule: RepeatRule | null): RepeatShape => {
  if (rule === null) return { kind: "once" };
  const every = rule.everyMinutes;
  if (every !== undefined) {
    if (every % MINUTES_PER_DAY === 0) return { kind: "everyDays", count: every / MINUTES_PER_DAY };
    if (every % MINUTES_PER_HOUR === 0)
      return { kind: "everyHours", count: every / MINUTES_PER_HOUR };
    return { kind: "everyMinutes", count: every };
  }
  const time = clockOf(rule.at ?? 0);
  if (rule.dayOfMonth !== undefined) return { kind: "monthly", day: rule.dayOfMonth, time };
  const days = rule.days ?? [];
  // Every day of the week is every day.
  if (days.length > 0 && days.length < WEEKDAYS.length)
    return { kind: "weekly", days: days.map((day) => WEEKDAYS.indexOf(day)), time };
  return { kind: "daily", time };
};
