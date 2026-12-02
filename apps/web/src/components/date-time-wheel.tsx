import { WheelPicker } from "@folio/ui";
import { useMemo } from "react";
import { useLocale } from "use-intl";

// `part` picks the date or time wheels; only that part's fields change. Second precision keeps
// same-day activities in their real order. `min` / `max` bound the wheels: a year, month or day
// outside them is not offered, and a time outside them is pulled back to the bound.

// Local time throughout: manual activity times are wall-clock input.
function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}
const pad2 = (n: number) => String(n).padStart(2, "0");
const numOpts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ value: String(i), label: pad2(i) }));

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

export function DateTimeWheel({
  part,
  value,
  onChange,
  min,
  max,
  className,
}: {
  part: "date" | "time";
  value: number;
  onChange: (ms: number) => void;
  min: number;
  max: number;
  className?: string;
}) {
  const locale = useLocale();
  const d = new Date(value);
  const year = d.getFullYear();
  const monthIndex = d.getMonth();
  const day = d.getDate();
  const hour = d.getHours();
  const minute = d.getMinutes();
  const second = d.getSeconds();

  const monthFmt = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short" }), [locale]);
  const lo = new Date(min);
  const hi = new Date(max);
  const atLoYear = year === lo.getFullYear();
  const atHiYear = year === hi.getFullYear();
  const firstMonth = atLoYear ? lo.getMonth() : 0;
  const lastMonth = atHiYear ? hi.getMonth() : 11;
  const months = useMemo(
    () =>
      range(firstMonth, lastMonth).map((i) => ({
        value: String(i),
        label: monthFmt.format(new Date(2000, i, 1)),
      })),
    [monthFmt, firstMonth, lastMonth],
  );

  const loYear = lo.getFullYear();
  const hiYear = hi.getFullYear();
  const years = useMemo(() => range(loYear, hiYear).map(String), [loYear, hiYear]);

  const firstDay = atLoYear && monthIndex === lo.getMonth() ? lo.getDate() : 1;
  const lastDay =
    atHiYear && monthIndex === hi.getMonth() ? hi.getDate() : daysInMonth(year, monthIndex);
  const days = useMemo(() => range(firstDay, lastDay).map(String), [firstDay, lastDay]);
  const hours = useMemo(() => numOpts(24), []);
  const minutes = useMemo(() => numOpts(60), []);
  const seconds = useMemo(() => numOpts(60), []);

  // Clamp the day when the month/year change makes it invalid (e.g. Jan 31 → Feb).
  const compose = (y: number, m: number, dd: number, hh: number, mi: number, ss: number) => {
    const clampedDay = Math.min(dd, daysInMonth(y, m));
    const ms = new Date(y, m, clampedDay, hh, mi, ss, 0).getTime();
    onChange(Math.min(Math.max(ms, min), max));
  };

  const rowClass = `flex items-stretch gap-1 rounded-2xl border border-border bg-background p-2 ${className ?? ""}`;

  if (part === "date") {
    return (
      <div className={rowClass}>
        <WheelPicker
          options={months}
          value={String(monthIndex)}
          onValueChange={(v) => compose(year, Number(v), day, hour, minute, second)}
          className="flex-1 border-0 bg-transparent"
          sound
          aria-label="Month"
        />
        <WheelPicker
          options={days}
          value={String(day)}
          onValueChange={(v) => compose(year, monthIndex, Number(v), hour, minute, second)}
          className="w-14 border-0 bg-transparent"
          sound
          aria-label="Day"
        />
        <WheelPicker
          options={years}
          value={String(year)}
          onValueChange={(v) => compose(Number(v), monthIndex, day, hour, minute, second)}
          className="w-20 border-0 bg-transparent"
          sound
          aria-label="Year"
        />
      </div>
    );
  }

  return (
    <div className={rowClass}>
      <WheelPicker
        options={hours}
        value={String(hour)}
        onValueChange={(v) => compose(year, monthIndex, day, Number(v), minute, second)}
        className="flex-1 border-0 bg-transparent"
        sound
        aria-label="Hour"
      />
      <WheelPicker
        options={minutes}
        value={String(minute)}
        onValueChange={(v) => compose(year, monthIndex, day, hour, Number(v), second)}
        className="flex-1 border-0 bg-transparent"
        sound
        aria-label="Minute"
      />
      <WheelPicker
        options={seconds}
        value={String(second)}
        onValueChange={(v) => compose(year, monthIndex, day, hour, minute, Number(v))}
        className="flex-1 border-0 bg-transparent"
        sound
        aria-label="Second"
      />
    </div>
  );
}
