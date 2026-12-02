import { fireEvent, render } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";

// Occurred-at picker: date and time wheels each change only their own field, recombined in local time.
// Day clamps to month end on a month change (1/31 → Feb), and milliseconds are zeroed.
// With reduced motion the wheels render as clickable buttons; tests use that path (click = select).
vi.mock("motion/react", async (orig) => ({
  ...(await orig<object>()),
  useReducedMotion: () => true,
}));

const { DateTimeWheel } = await import("@/components/date-time-wheel");

// A fixed year, bounds passed in: nothing here reads the clock. Local Date throughout.
const Y = 2020;
const BASE = new Date(Y, 0, 31, 10, 20, 30, 999).getTime(); // Jan 31 10:20:30.999
const WIDE = { min: new Date(Y - 5, 0, 1).getTime(), max: new Date(Y + 1, 11, 31).getTime() };

function mount(
  part: "date" | "time",
  bounds: { min: number; max: number } = WIDE,
  value: number = BASE,
) {
  const onChange = vi.fn();
  const utils = render(
    <IntlProvider locale="en" timeZone="UTC">
      <DateTimeWheel part={part} value={value} onChange={onChange} {...bounds} />
    </IntlProvider>,
  );
  // The nth wheel (date: month/day/year; time: hour/minute/second).
  const wheel = (n: number) => utils.container.querySelectorAll("ul")[n] as HTMLElement;
  const cell = (n: number, label: string) =>
    [...wheel(n).querySelectorAll("button")].find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement;
  const picked = () => new Date(onChange.mock.calls.at(-1)?.[0] as number);
  const labels = (n: number) => [...wheel(n).querySelectorAll("button")].map((b) => b.textContent);
  return { ...utils, onChange, cell, picked, labels };
}

describe("DateTimeWheel — bounds", () => {
  // `max` = today (Jun 15), `min` = Bitcoin's first block day.
  const bounds = { min: new Date(2009, 0, 3).getTime(), max: new Date(Y, 5, 15, 12).getTime() };

  it("years run from the first allowed year (2009) to this one: a 2013 buy can be picked", () => {
    const { labels } = mount("date", bounds);
    const years = labels(2);
    expect(years[0]).toBe("2009");
    expect(years.at(-1)).toBe(String(Y));
    expect(years).toContain("2013");
  });

  it("this year offers no month after this one, this month no day after today", () => {
    const { labels } = mount("date", bounds, new Date(Y, 5, 10, 9).getTime());
    expect(labels(0).at(-1)).toBe("Jun");
    expect(labels(1).at(-1)).toBe("15");
  });

  it("a time past `max` on the last day is pulled back to `max`", () => {
    const { cell, picked } = mount("time", bounds, new Date(Y, 5, 15, 9).getTime());
    fireEvent.click(cell(0, "23"));
    expect(picked().getTime()).toBe(bounds.max);
  });
});

describe("DateTimeWheel — date", () => {
  it("changing the day changes only the day; time kept, ms zeroed", () => {
    const { cell, onChange } = mount("date");
    fireEvent.click(cell(1, "15"));
    expect(onChange).toHaveBeenCalledWith(new Date(Y, 0, 15, 10, 20, 30, 0).getTime());
  });

  it("1/31 moved to February → day clamps to Feb's end, no overflow into March", () => {
    const { cell, picked } = mount("date");
    fireEvent.click(cell(0, "Feb"));
    const febEnd = new Date(Y, 2, 0).getDate(); // 28 or 29
    expect(picked().getTime()).toBe(new Date(Y, 1, febEnd, 10, 20, 30, 0).getTime());
  });

  it("changing the year changes only the year", () => {
    const { cell, onChange } = mount("date");
    fireEvent.click(cell(2, String(Y - 2)));
    expect(onChange).toHaveBeenCalledWith(new Date(Y - 2, 0, 31, 10, 20, 30, 0).getTime());
  });
});

describe("DateTimeWheel — time", () => {
  it("hour / minute / second each change their own field; date untouched", () => {
    const { cell, onChange } = mount("time");
    fireEvent.click(cell(0, "05"));
    expect(onChange).toHaveBeenLastCalledWith(new Date(Y, 0, 31, 5, 20, 30, 0).getTime());
    fireEvent.click(cell(1, "07"));
    expect(onChange).toHaveBeenLastCalledWith(new Date(Y, 0, 31, 10, 7, 30, 0).getTime());
    fireEvent.click(cell(2, "59"));
    expect(onChange).toHaveBeenLastCalledWith(new Date(Y, 0, 31, 10, 20, 59, 0).getTime());
  });
});
