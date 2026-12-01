// The two recurring runs, in UTC. `daily` enqueues the per-user daily jobs; `sweep` starts the
// hourly sync round. The sweep sits at :30 so the two never fire together
// (tests/cron-schedules.test.ts pins this); hourly gives the 24h PnL segmentation its cut points.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface Schedule {
  readonly name: "daily" | "sweep";
  readonly minute: number;
  /** Hour of the day; absent = every hour. */
  readonly hour?: number;
}

export const SCHEDULES: readonly Schedule[] = [
  { name: "daily", hour: 23, minute: 0 },
  { name: "sweep", minute: 30 },
];

const periodOf = (schedule: Schedule): number => (schedule.hour === undefined ? HOUR_MS : DAY_MS);

const offsetOf = (schedule: Schedule): number =>
  (schedule.hour ?? 0) * HOUR_MS + schedule.minute * MINUTE_MS;

// Epoch milliseconds count from a UTC midnight, so UTC wall-clock ticks are plain modular arithmetic.
/** The most recent tick at or before `now`. */
export const lastTickAt = (schedule: Schedule, now: number): number => {
  const period = periodOf(schedule);
  const offset = offsetOf(schedule);
  return Math.floor((now - offset) / period) * period + offset;
};

export const nextTickAt = (schedule: Schedule, now: number): number =>
  lastTickAt(schedule, now) + periodOf(schedule);

/** The schedule as a cron expression, for logs. */
export const cronOf = (schedule: Schedule): string =>
  `${schedule.minute} ${schedule.hour ?? "*"} * * *`;
