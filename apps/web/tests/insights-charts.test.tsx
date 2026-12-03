import type { Currency } from "@folio/oracle-basic";
import { SUPPORTED_CURRENCIES } from "@folio/oracle-basic";
import { cleanup, render, screen } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryPoint } from "@/lib/core/history";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { CurrencyProvider } from "@/lib/hooks/use-prefer-currency";
import { messages } from "@/lib/i18n/messages";
import { OTHERS_KEY } from "@/routes/_authed/-insights/allocation";
import { AllocationPie } from "@/routes/_authed/-insights/allocation-pie";
import { PortfolioChart } from "@/routes/_authed/-insights/portfolio-chart";
import { readableNumbers, revealMasked } from "./helpers/readable-text";

//

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 10);

class SizedResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) {}
  observe(target: Element) {
    this.cb(
      [{ target, contentRect: { width: 600, height: 220 } } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

const originalRO = globalThis.ResizeObserver;
beforeEach(() => {
  globalThis.ResizeObserver = SizedResizeObserver as unknown as typeof ResizeObserver;
});
afterEach(() => {
  globalThis.ResizeObserver = originalRO;
  vi.restoreAllMocks();
  cleanup();
});

const EUR = SUPPORTED_CURRENCIES.find((c) => c.code === "EUR") as Currency;

function wrap(
  ui: ReactNode,
  opts: { currency?: { currency: Currency; rate: number }; hide?: boolean } = {},
) {
  let tree = (
    <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
      {ui}
    </IntlProvider>
  );
  if (opts.currency) tree = <CurrencyProvider value={opts.currency}>{tree}</CurrencyProvider>;
  if (opts.hide != null)
    tree = <BalancePrivacyProvider hideBalances={opts.hide}>{tree}</BalancePrivacyProvider>;
  return render(tree);
}

// The points are Jan 5 and Jan 10 and the time grid fills the days between; date labels are not amounts.
const CHART_DATES = ["Jan 5", "Jan 6", "Jan 7", "Jan 8", "Jan 9", "Jan 10"];
const series = (points: [number, number][]): HistoryPoint[] =>
  points.map(([t, total]) => ({ t, total }));

// The chart's values are also rendered as a table for screen readers; it shows what the readout shows.
describe("PortfolioChart: currency and privacy", () => {
  it("amounts convert to the preferred currency", () => {
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 - 5 * DAY, 1_000],
          [T0, 13_100],
        ])}
      />,
      { currency: { currency: EUR, rate: 0.5 } },
    );
    const text = container.querySelector("table")?.textContent ?? "";
    expect(text).toContain("€26,200.00");
    expect(text).not.toContain("$");
  });

  it("privacy on: values are withheld, not just blurred", () => {
    // jsdom lays nothing out; the plot draws its axis only once it has a width.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 - 5 * DAY, 1_000],
          [T0, 13_100],
        ])}
      />,
      { hide: true },
    );
    const text = container.textContent ?? "";
    expect(text).not.toContain("13,100");
    expect(container.querySelector("table")?.textContent).toContain("•••");
    // Axis ticks too: "$0 … $15K" gives the magnitude away as surely as the readout.
    expect(readableNumbers(container, CHART_DATES)).toEqual([]);
  });
});

const tableRows = (container: HTMLElement) =>
  [...container.querySelectorAll("tbody tr")].map((tr) => [
    tr.querySelector("th")?.textContent ?? "",
    tr.querySelector("td")?.textContent ?? "",
  ]);

describe("PortfolioChart: time axis", () => {
  it("two points in the same minute: the chart ends at the later (live) value, not the earlier one", () => {
    // One account synced at :10, the second at :40: the earlier point holds one account's value.
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 + 10_000, 102_200],
          [T0 + 40_000, 204_400],
        ])}
      />,
    );
    expect(tableRows(container).at(-1)?.[1]).toBe("$204,400.00");
  });

  it("points within one second are one moment: says what it waits for, not a lone dot", () => {
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 + 55, 90_000],
          [T0 + 81, 270_000],
        ])}
      />,
    );
    expect(screen.getByText(messages.en.Insights.trendWaiting)).toBeTruthy();
    expect(container.querySelector("table")).toBeNull();
  });

  it("uneven dates are spaced by time: nine days at one value outweigh one day at the next", () => {
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 - 10 * DAY, 100],
          [T0 - DAY, 200],
          [T0, 300],
        ])}
      />,
    );
    const values = tableRows(container).map(([, v]) => v);
    const at100 = values.filter((v) => v === "$100.00").length;
    const at200 = values.filter((v) => v === "$200.00").length;
    expect(at200).toBeGreaterThan(0);
    expect(at100).toBeGreaterThan(5 * at200);
    expect(values.at(-1)).toBe("$300.00");
  });

  it("past a year the dates go numeric, so Chinese labels fit their tick (26/1/10, not 26年1月10日)", () => {
    const { container } = render(
      <IntlProvider locale="zh" messages={messages.zh} timeZone="UTC" now={new Date(T0)}>
        <PortfolioChart
          series={series([
            [T0 - 400 * DAY, 100],
            [T0, 300],
          ])}
        />
      </IntlProvider>,
    );
    const labels = tableRows(container).map(([label]) => label);
    expect(labels.at(-1)).toBe("26/1/10");
    // 400 days before 2026-01-10.
    expect(labels[0]).toBe("24/12/6");
  });

  it("a window under a year that reaches into last year names the year on every date", () => {
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 - 20 * DAY, 100],
          [T0, 300],
        ])}
      />,
    );
    const labels = tableRows(container).map(([label]) => label);
    // 20 days before 2026-01-10.
    expect(labels[0]).toBe("12/21/25");
    expect(labels.at(-1)).toBe("1/10/26");
  });

  it("axis ticks are round in the display currency", () => {
    // The plot draws its axis only once it has a measured width.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    // $4M at 1.25 USD per EUR is €3.2M: round euro ticks (€1M, €2M, €3M), not converted dollar
    // ticks ($1M → €800K, $2M → €1.6M).
    const { container } = wrap(
      <PortfolioChart
        series={series([
          [T0 - 5 * DAY, 2_000_000],
          [T0, 4_000_000],
        ])}
      />,
      { currency: { currency: EUR, rate: 1.25 } },
    );
    const millions = [...container.querySelectorAll("span[aria-hidden=true]")]
      .map((s) => s.textContent ?? "")
      .filter((tick) => /^€[\d.]+M$/.test(tick))
      .map((tick) => Number(tick.slice(1, -1)));
    expect(millions).toEqual([1, 2, 3, 4]);
  });
});

const USD = SUPPORTED_CURRENCIES.find((c) => c.code === "USD") as Currency;

// The pages are kept alive in <Activity>: a setting changed on another page reaches a hidden chart.
function KeptAlive({ mode, children }: { mode: "visible" | "hidden"; children: ReactNode }) {
  return <Activity mode={mode}>{children}</Activity>;
}

describe("charts kept alive across a display-currency or privacy change", () => {
  const trend = series([
    [T0 - 5 * DAY, 2_000_000],
    [T0, 4_000_000],
  ]);
  const ticks = (container: HTMLElement) =>
    [...container.querySelectorAll("span[aria-hidden=true]")]
      .map((s) => s.textContent ?? "")
      .filter((tick) => !CHART_DATES.includes(tick));

  function settingsTree(opts: {
    mode: "visible" | "hidden";
    currency: { currency: Currency; rate: number };
    hide: boolean;
  }) {
    return (
      <BalancePrivacyProvider hideBalances={opts.hide}>
        <CurrencyProvider value={opts.currency}>
          <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
            <KeptAlive mode={opts.mode}>
              <PortfolioChart series={trend} />
              <AllocationPie slices={[{ key: "btc", label: "BTC", value: 4_000_000 }]} />
            </KeptAlive>
          </IntlProvider>
        </CurrencyProvider>
      </BalancePrivacyProvider>
    );
  }

  it("switching currency while hidden leaves no tick or centre figure of the old currency", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const usd = { currency: USD, rate: 1 };
    const eur = { currency: EUR, rate: 0.5 };
    const { container, rerender } = render(
      settingsTree({ mode: "visible", currency: usd, hide: false }),
    );
    expect(ticks(container)).toContain("$4.00M");
    rerender(settingsTree({ mode: "hidden", currency: eur, hide: false }));
    rerender(settingsTree({ mode: "visible", currency: eur, hide: false }));
    // $4M at 0.5 EUR per USD: euro ticks up to €2M, and the donut centre reads €2,000,000.00.
    expect(ticks(container).filter((tick) => tick.includes("$"))).toEqual([]);
    expect(ticks(container)).toContain("€2.00M");
    expect(container.textContent).not.toContain("$4,000,000.00");
  });

  it("switching currency and turning hide balances on while hidden leaves no readable tick", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const { container, rerender } = render(
      settingsTree({ mode: "visible", currency: { currency: USD, rate: 1 }, hide: false }),
    );
    rerender(settingsTree({ mode: "hidden", currency: { currency: EUR, rate: 0.5 }, hide: true }));
    rerender(settingsTree({ mode: "visible", currency: { currency: EUR, rate: 0.5 }, hide: true }));
    expect(readableNumbers(container, CHART_DATES)).toEqual([]);
  });
});

const legendRows = (container: HTMLElement) =>
  [...container.querySelectorAll("li")].map((li) => li.textContent ?? "");

describe("AllocationPie: legend", () => {
  it("no slices: shows the no-data hint, draws no pie", () => {
    const { container } = wrap(<AllocationPie slices={[]} />);
    expect(screen.getByText("No data yet.")).toBeTruthy();
    expect(container.querySelector("li")).toBeNull();
  });

  it('one row per slice: name · rounded share · amount; the merged tail shows "Others"', () => {
    const { container } = wrap(
      <AllocationPie
        slices={[
          { key: "btc", label: "BTC", value: 666 },
          { key: "eth", label: "ETH", value: 234 },
          { key: OTHERS_KEY, label: OTHERS_KEY, value: 100 },
        ]}
      />,
    );
    expect(legendRows(container)).toEqual(["BTC67%$666.00", "ETH23%$234.00", "Others10%$100.00"]);
  });

  it('the legend\'s percents never add to 101; every slice under 1% reads "<1%", equal values alike', () => {
    const { container } = wrap(
      <AllocationPie
        slices={[
          { key: "a", label: "Bitcoin", value: 8_071 },
          { key: "b", label: "Ethereum", value: 1_593 },
          { key: "c", label: "Base", value: 187 },
          { key: "d", label: "Manual", value: 67 },
          { key: OTHERS_KEY, label: OTHERS_KEY, value: 82 },
        ]}
      />,
    );
    const pcts = legendRows(container).map((row) => /(<?\d+)%/.exec(row)?.[1]);
    // 0.67% and 0.82% are under 1%: "<1%", not "0%" beside an amount, and not a whole point.
    expect(pcts).toEqual(["81", "16", "2", "<1", "<1"]);
    cleanup();

    // Two accounts of $29,645 in a $7,238,309 total, 0.41% each: the same label for both.
    const tied = wrap(
      <AllocationPie
        slices={[
          { key: "a", label: "Vitalik", value: 7_179_019 },
          { key: "b", label: "Long name", value: 29_645 },
          { key: "c", label: "r3-btc", value: 29_645 },
        ]}
      />,
    );
    expect(legendRows(tied.container).map((row) => /(<?\d+)%/.exec(row)?.[1])).toEqual([
      "99",
      "<1",
      "<1",
    ]);
  });

  it("holdings without a price have no slice, and the chart says how many it leaves out", () => {
    wrap(<AllocationPie slices={[{ key: "btc", label: "BTC", value: 50 }]} unpricedCount={2} />);
    expect(screen.getByText("2 holdings without a price are not shown.")).toBeTruthy();
  });

  it("total 0: the no-data hint, no NaN", () => {
    const { container } = wrap(<AllocationPie slices={[{ key: "x", label: "X", value: 0 }]} />);
    expect(screen.getByText("No data yet.")).toBeTruthy();
    expect(container.textContent).not.toContain("NaN");
  });

  it("amounts convert to the preferred currency", () => {
    const { container } = wrap(
      <AllocationPie slices={[{ key: "btc", label: "BTC", value: 50 }]} />,
      {
        currency: { currency: EUR, rate: 0.5 },
      },
    );
    expect(legendRows(container)).toEqual(["BTC100%€100.00"]);
  });

  it("the centre total is compact, so a seven-figure total fits the ring's hole; the legend stays exact", () => {
    const { container } = wrap(
      <AllocationPie
        slices={[
          { key: "btc", label: "BTC", value: 6_368_198.52 },
          { key: "eth", label: "ETH", value: 873_074.36 },
        ]}
      />,
    );
    const centre = container.querySelector("[aria-live=polite]");
    expect(centre?.textContent).toContain("$7.24M");
    expect(legendRows(container)[0]).toBe("BTC88%$6,368,198.52");
  });

  it("privacy on: the centre total and each slice amount masked, share kept", () => {
    const { container } = wrap(
      <AllocationPie
        slices={[
          { key: "btc", label: "BTC", value: 75 },
          { key: "eth", label: "ETH", value: 25 },
        ]}
      />,
      { hide: true },
    );
    expect(screen.getByText("75%")).toBeTruthy();
    expect(readableNumbers(container)).toEqual([]);
    expect(revealMasked(container)).toEqual(["$100.00", "$75.00", "$25.00"]);
  });
});
