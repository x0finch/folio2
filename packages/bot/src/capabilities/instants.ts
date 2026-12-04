import { type LocalTime, MS_PER_DAY } from "./local-time";

const NOON_UTC = "T12:00:00Z";
const HALF_DAY_MS = MS_PER_DAY / 2;
const NEVER = "never";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ENDS_WITH_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The last moment of that local day, for a date given without a time: it reads as that day. */
export const endOfLocalDay = (date: string, local: LocalTime): number => {
  let probe = Date.parse(`${date}${NOON_UTC}`);
  // Zones far east of UTC are already on the next day at noon UTC.
  if (local.dateKey(probe) > date) probe -= HALF_DAY_MS;
  return probe + local.msUntilNextMidnight(probe) - 1;
};

/**
 * When an `until` ends: a date is the end of that day in the owner's zone, a time must carry its
 * offset, and "never" means no end. A string is the reason it cannot be read.
 */
export const parseUntil = (
  until: string,
  now: number,
  local: LocalTime,
): { readonly expiresAt: number | undefined } | string => {
  const value = until.trim();
  if (value.toLowerCase() === NEVER) return { expiresAt: undefined };
  const expiresAt = DATE_ONLY.test(value)
    ? endOfLocalDay(value, local)
    : ENDS_WITH_OFFSET.test(value)
      ? Date.parse(value)
      : Number.NaN;
  if (Number.isNaN(expiresAt))
    return `"${value}" is not a date (YYYY-MM-DD), a time with a zone offset, or "${NEVER}"`;
  if (expiresAt <= now) return `"${value}" has already passed`;
  return { expiresAt };
};

/**
 * A moment the brain names: "now", a date (the end of that day in the owner's zone: its close), or
 * a time with a zone offset. A string is the reason it cannot be read.
 */
export const parseInstant = (text: string, now: number, local: LocalTime): number | string => {
  const value = text.trim();
  if (value.toLowerCase() === "now") return now;
  const at = DATE_ONLY.test(value)
    ? endOfLocalDay(value, local)
    : ENDS_WITH_OFFSET.test(value)
      ? Date.parse(value)
      : Number.NaN;
  if (Number.isNaN(at))
    return `"${value}" is not "now", a date (YYYY-MM-DD) or a time with a zone offset (Z or +08:00)`;
  return at;
};
