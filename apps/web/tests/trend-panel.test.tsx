import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import type { HistoryPoint } from "@/lib/core/history";
import { useChartScrub } from "@/lib/hooks/use-chart-scrub";
import { messages } from "@/lib/i18n/messages";
import { TrendPanel } from "@/routes/_authed/-home/hero/trend-panel";

afterEach(cleanup);

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

const two: HistoryPoint[] = [
  { t: T0 - DAY, total: 100 },
  { t: T0, total: 110 },
];

function renderPanel(props: Partial<Parameters<typeof TrendPanel>[0]> = {}) {
  const { container } = render(
    <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
      <TrendPanel series={[]} {...props} />
    </IntlProvider>,
  );
  return container;
}

const note = () => screen.queryByText(/two different hours/i);
const chartWrapper = (c: HTMLElement) =>
  c.querySelector("[data-slot=sparkline]:not([aria-hidden])");
const decoration = (c: HTMLElement) => c.querySelector("[class*='pointer-events-none']");

describe("four states", () => {
  it("two or more points: draws the chart, no copy", () => {
    const c = renderPanel({ series: two });
    expect(chartWrapper(c)).toBeTruthy();
    expect(note()).toBeNull();
  });

  it("too few points: shows copy", () => {
    const c = renderPanel({ series: [{ t: T0, total: 110 }] });
    expect(note()).toBeTruthy();
    expect(chartWrapper(c)).toBeNull();
  });

  it("still loading: renders nothing (otherwise copy flashes then is covered by the chart)", () => {
    const c = renderPanel({ loading: true });
    expect(note()).toBeNull();
    expect(c.firstChild).toBeNull();
  });

  it("while loading decorate also yields: do not draw the decoration yet", () => {
    const c = renderPanel({ loading: true, decorate: true });
    expect(note()).toBeNull();
    expect(decoration(c)).toBeNull();
    expect(c.firstChild).toBeNull();
  });

  it("decorate: draws a flat line, never a made-up trend, no copy", () => {
    const c = renderPanel({ decorate: true });
    expect(note()).toBeNull();
    const summary = decoration(c)?.querySelector("svg")?.getAttribute("aria-label") ?? "";
    expect(summary).toContain("from 0 to 0");
    expect(summary).not.toMatch(/\b(up|down)\b/);
  });

  it("**decorate yields to real data**: with both on, the real chart is drawn", () => {
    const c = renderPanel({ series: two, decorate: true });
    expect(chartWrapper(c)).toBeTruthy();
    expect(note()).toBeNull();
  });
});

function wrap({ children }: { children: ReactNode }) {
  return (
    <IntlProvider locale="en" messages={{}} timeZone="UTC" now={new Date(0)}>
      {children}
    </IntlProvider>
  );
}

const AUG_12_1530_UTC = Date.UTC(2026, 7, 12, 15, 30);

describe("useChartScrub", () => {
  it("scrubbing to a point: gives that point + month/day/hour/minute", () => {
    const { result } = renderHook(() => useChartScrub(), { wrapper: wrap });
    act(() => {
      result.current.onActive({ t: AUG_12_1530_UTC, total: 1234 });
    });
    expect(result.current.point).toEqual({ t: AUG_12_1530_UTC, total: 1234 });
    expect(result.current.label).toContain("Aug");
    expect(result.current.label).toContain("12");
    expect(result.current.label).toMatch(/03:30|15:30/);
  });

  it("not scrubbing, and again after release / leave: no point, no time (caller shows the live value)", () => {
    const { result } = renderHook(() => useChartScrub(), { wrapper: wrap });
    expect(result.current.point).toBeNull();
    expect(result.current.label).toBeNull();
    act(() => {
      result.current.onActive({ t: AUG_12_1530_UTC, total: 1234 });
    });
    act(() => {
      result.current.onActive(null);
    });
    expect(result.current.point).toBeNull();
    expect(result.current.label).toBeNull();
  });
});
