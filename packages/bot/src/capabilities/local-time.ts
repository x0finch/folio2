export const MS_PER_MINUTE = 60_000;
export const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;
const MS_PER_SECOND = 1_000;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;

const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface LocalMoment {
  /** `YYYY-MM-DD` */
  readonly date: string;
  /** `HH:MM`, 24-hour. */
  readonly time: string;
  readonly weekday: string;
  readonly minutesOfDay: number;
}

export interface LocalTime {
  readonly timeZone: string;
  readonly at: (epochMs: number) => LocalMoment;
  /** One spelling for every time the brain or the owner reads: `Wed 2 Dec 2026, 02:00 (Asia/Shanghai)`. */
  readonly format: (epochMs: number) => string;
  readonly dateKey: (epochMs: number) => string;
  readonly minutesOfDay: (epochMs: number) => number;
  /** Always positive. Off by the shift on a day the zone changes its clocks. */
  readonly msUntilNextMidnight: (epochMs: number) => number;
  /** Always positive; a full day when it is that minute now. Off by the shift across a DST change. */
  readonly msUntil: (epochMs: number, minutesOfDay: number) => number;
}

/** Minutes since midnight of a 24-hour `HH:MM`. Throws on anything else: a config mistake. */
export const parseClockTime = (text: string): number => {
  const match = CLOCK_TIME.exec(text);
  if (match === null) throw new RangeError(`not a 24-hour HH:MM time: "${text}"`);
  return Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]);
};

/** Whether a minute of the day is inside `[start, end)`; a window with start after end crosses midnight. */
export const inDailyWindow = (minutesOfDay: number, start: number, end: number): boolean =>
  start <= end
    ? minutesOfDay >= start && minutesOfDay < end
    : minutesOfDay >= start || minutesOfDay < end;

/** Wall-clock reads in one IANA zone. Throws a `RangeError` for a zone the runtime does not know. */
export const makeLocalTime = (timeZone: string): LocalTime => {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "long",
  });

  const readable = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  });

  const partsOf = (formatter: Intl.DateTimeFormat, epochMs: number) => {
    const found: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
    for (const part of formatter.formatToParts(new Date(epochMs))) found[part.type] = part.value;
    return found;
  };
  const parts = (epochMs: number) => partsOf(format, epochMs);

  const at = (epochMs: number): LocalMoment => {
    const { year, month, day, hour, minute, weekday } = parts(epochMs);
    return {
      date: `${year}-${month}-${day}`,
      time: `${hour}:${minute}`,
      weekday: weekday ?? "",
      minutesOfDay: Number(hour) * MINUTES_PER_HOUR + Number(minute),
    };
  };

  const msSinceMidnight = (epochMs: number): number => {
    const { hour, minute, second } = parts(epochMs);
    const minutes = Number(hour) * MINUTES_PER_HOUR + Number(minute);
    // Zone offsets are whole seconds, so the sub-second part is the same on every wall clock.
    const subSecond = ((epochMs % MS_PER_SECOND) + MS_PER_SECOND) % MS_PER_SECOND;
    return minutes * MS_PER_MINUTE + Number(second) * MS_PER_SECOND + subSecond;
  };

  return {
    timeZone,
    at,
    format: (epochMs) => {
      const { weekday, day, month, year, hour, minute } = partsOf(readable, epochMs);
      return `${weekday} ${day} ${month} ${year}, ${hour}:${minute} (${timeZone})`;
    },
    dateKey: (epochMs) => at(epochMs).date,
    minutesOfDay: (epochMs) => at(epochMs).minutesOfDay,
    msUntilNextMidnight: (epochMs) => MS_PER_DAY - msSinceMidnight(epochMs),
    msUntil: (epochMs, minutesOfDay) => {
      const target = (minutesOfDay % MINUTES_PER_DAY) * MS_PER_MINUTE;
      const wait = (target - msSinceMidnight(epochMs) + MS_PER_DAY) % MS_PER_DAY;
      return wait === 0 ? MS_PER_DAY : wait;
    },
  };
};
