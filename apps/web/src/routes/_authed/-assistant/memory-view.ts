// The memory screen's date handling, in the browser's zone: a memory kept "until" a day lasts to the
// end of that day, as the assistant's own `until` does in the owner's zone.

const pad = (value: number) => String(value).padStart(2, "0");

/** `YYYY-MM-DD` of the local day `at` falls on, as a date input holds it. */
export const dateInputValue = (at: number): string => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** The last millisecond of a date input's local day; null when the input holds no date. */
export const endOfLocalDay = (value: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  return new Date(year, month - 1, day + 1).getTime() - 1;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** A temporary memory's end when the owner has not picked one: a week from now. */
const DEFAULT_TEMPORARY_DAYS = 7;

export const defaultEndDate = (now: number): string =>
  dateInputValue(now + DEFAULT_TEMPORARY_DAYS * DAY_MS);
