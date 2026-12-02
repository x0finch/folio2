// When a schedule fires, in UTC. Epoch milliseconds count from a UTC midnight, so UTC wall-clock
// ticks are plain modular arithmetic.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface ScheduleTiming {
  /** The key its last finished tick is stored under. */
  readonly name: string;
  readonly minute: number;
  /** Hour of the day; absent = every hour. */
  readonly hour?: number;
}

const periodOf = (schedule: ScheduleTiming): number =>
  schedule.hour === undefined ? HOUR_MS : DAY_MS;

const offsetOf = (schedule: ScheduleTiming): number =>
  (schedule.hour ?? 0) * HOUR_MS + schedule.minute * MINUTE_MS;

/** The most recent tick at or before `now`. */
export const lastTickAt = (schedule: ScheduleTiming, now: number): number => {
  const period = periodOf(schedule);
  const offset = offsetOf(schedule);
  return Math.floor((now - offset) / period) * period + offset;
};

export const nextTickAt = (schedule: ScheduleTiming, now: number): number =>
  lastTickAt(schedule, now) + periodOf(schedule);

/** The schedule as a cron expression, for logs. */
export const cronOf = (schedule: ScheduleTiming): string =>
  `${schedule.minute} ${schedule.hour ?? "*"} * * *`;
