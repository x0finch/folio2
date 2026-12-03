import { QueryClient, QueryClientProvider, queryOptions } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryPoint, PortfolioHistoryRaw } from "@/lib/core/history";
import type { Holding } from "@/lib/core/portfolio";
import { messages } from "@/lib/i18n/messages";
import type { PortfolioOverview } from "@/lib/queries/portfolio";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

const h = vi.hoisted(() => ({
  history: vi.fn<(id: string, range: string) => Promise<PortfolioHistoryRaw>>(),
  overview: vi.fn<() => PortfolioOverview>(),
  chartSeries: [] as HistoryPoint[][],
  chartMounts: 0,
  selectedId: "p1",
}));

vi.mock("@/lib/hooks/use-portfolio", () => ({
  usePortfolio: () => ({ selectedId: h.selectedId }),
}));
vi.mock("@/lib/queries/portfolio", () => ({
  portfolioHistoryQuery: (id: string, range: string) =>
    queryOptions({ queryKey: ["history", id, range], queryFn: () => h.history(id, range) }),
}));
vi.mock("@/lib/queries/portfolio-overview-compose", () => ({
  usePortfolioOverview: () => h.overview(),
}));
vi.mock("@/routes/_authed/-home/header-sync", () => ({ HeaderSync: () => null }));
vi.mock("@/routes/_authed/-insights/portfolio-chart", () => ({
  PortfolioChart: ({ series }: { series: HistoryPoint[] }) => {
    h.chartSeries.push(series);
    const [mount] = useState(() => ++h.chartMounts);
    return (
      <div data-testid="chart" data-mount={mount}>
        {series.length} points
      </div>
    );
  },
}));

const { Insights } = await import("@/routes/_authed/-insights");

const holding = (
  key: string,
  symbol: string,
  value: number,
  platform: { id: string; name: string },
  account: { id: string; label: string },
): Holding => ({
  key,
  token: { symbol, name: symbol },
  totalValue: value,
  gain24h: null,
  sources: [{ platform, account, amount: 1, value, kind: "spot" }],
});

const eth = { id: "ethereum", name: "Ethereum" };
const cex = { id: "binance", name: "Binance" };
const cold = { id: "a1", label: "Cold" };
const hot = { id: "a2", label: "Hot" };

const overview = (): PortfolioOverview => ({
  holdings: [
    holding("btc", "BTC", 600, cex, hot),
    holding("eth", "ETH", 300, eth, cold),
    holding("usdc", "USDC", 100, eth, hot),
  ],
  sections: [],
  accountTotals: [{ account: cold, totalUsd: 200, takenAt: null }],
  totalUsd: 1_000,
  holdingsSubtotal: 1_000,
  defiSubtotal: 0,
  pending: false,
});

const raw = (over: Partial<PortfolioHistoryRaw> = {}): PortfolioHistoryRaw => ({
  rows: [
    { accountId: "a1", takenAt: T0, totalUsd: 100 },
    { accountId: "a1", takenAt: T0 + 3_600_000, totalUsd: 120 },
    { accountId: "a1", takenAt: T0 + 2 * DAY, totalUsd: 150 },
  ],
  archivedAt: [],
  liveAccountIds: ["a1"],
  ...over,
});

beforeEach(() => {
  h.history.mockReset();
  h.history.mockImplementation(async () => raw());
  h.overview.mockReset();
  h.overview.mockImplementation(overview);
  h.chartSeries = [];
  h.chartMounts = 0;
  h.selectedId = "p1";
});
afterEach(cleanup);

function mount(locale: "en" | "zh" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC">
        <Insights />
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, rerender: () => view.rerender(tree()) };
}

const lastSeries = () => h.chartSeries.at(-1) ?? [];

describe("trend card", () => {
  it('fetches the current portfolio history with the "All" window', async () => {
    mount();
    await screen.findByTestId("chart");
    expect(h.history).toHaveBeenCalledWith("p1", "all");
    expect(screen.getByText("Portfolio value")).toBeTruthy();
  });

  it("history still loading: skeleton, no chart", () => {
    h.history.mockImplementation(() => new Promise(() => {}));
    const { container } = mount();
    expect(screen.queryByTestId("chart")).toBeNull();
    expect(container.querySelector("[data-slot=skeleton]")).toBeTruthy();
  });

  it("every point reaches the chart, the last replaced with the live overview value", async () => {
    mount();
    await screen.findByTestId("chart");
    expect(lastSeries().map((p) => p.total)).toEqual([100, 120, 200]);
  });

  it("the range control refetches that window", async () => {
    mount();
    await screen.findByTestId("chart");
    fireEvent.click(screen.getByRole("tab", { name: "7D" }));
    await waitFor(() => expect(h.history).toHaveBeenCalledWith("p1", "7d"));
    await screen.findByTestId("chart");
  });

  it("another portfolio mounts a fresh chart instead of morphing the old one", async () => {
    const view = mount();
    expect((await screen.findByTestId("chart")).dataset.mount).toBe("1");
    h.selectedId = "p2";
    view.rerender();
    await waitFor(() => expect(h.history).toHaveBeenCalledWith("p2", "all"));
    await waitFor(() => expect(screen.getByTestId("chart").dataset.mount).toBe("2"));
  });

  it("fewer than two points: says what the chart waits for, no chart", async () => {
    h.history.mockImplementation(async () =>
      raw({ rows: [{ accountId: "a1", takenAt: T0, totalUsd: 100 }] }),
    );
    mount();
    await waitFor(() =>
      expect(screen.getAllByText(messages.en.Insights.trendWaiting).length).toBeGreaterThan(0),
    );
    expect(screen.queryByTestId("chart")).toBeNull();
  });
});

const legend = () => [...document.querySelectorAll("li")].map((li) => li.textContent);

describe("distribution card", () => {
  it("split by token by default, sorted by amount descending", () => {
    mount();
    expect(screen.getByText("Allocation")).toBeTruthy();
    expect(legend()).toEqual(["BTC60%$600.00", "ETH30%$300.00", "USDC10%$100.00"]);
  });

  it("switch to by chain: legend uses platform names; by account: account names", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "By chain" }));
    expect(legend()).toEqual(["Binance60%$600.00", "Ethereum40%$400.00"]);
    fireEvent.click(screen.getByRole("tab", { name: "By account" }));
    expect(legend()).toEqual(["Hot70%$700.00", "Cold30%$300.00"]);
  });

  it("by chain in Chinese: manual holdings read 手动 (the platform name is a word, not a brand)", () => {
    const manual = { id: "manual", name: "Manual" };
    h.overview.mockImplementation(() => ({
      ...overview(),
      holdings: [...overview().holdings, holding("btc-m", "BTC", 1_000, manual, cold)],
    }));
    mount("zh");
    fireEvent.click(screen.getByRole("tab", { name: messages.zh.Insights.byChain }));
    expect(legend()[0]).toMatch(/^手动/);
  });

  it("the total is token holdings, and what net worth adds (DeFi, perps) is stated", () => {
    h.overview.mockImplementation(() => ({ ...overview(), totalUsd: 1_250, defiSubtotal: 250 }));
    mount();
    expect(screen.getByText("Token holdings")).toBeTruthy();
    expect(screen.getByText(/Excludes DeFi and perp positions/).textContent).toBe(
      "Excludes DeFi and perp positions: $250.00",
    );
  });

  it("nothing outside the slices: no exclusion line", () => {
    mount();
    expect(screen.queryByText(/Excludes/)).toBeNull();
  });
});
