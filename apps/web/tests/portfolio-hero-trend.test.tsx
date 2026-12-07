import { cleanup, render, screen } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HistoryPoint } from "@/lib/core/history";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type { HoldingLike } from "@/routes/_authed/-home/hero/hero-stats";
import { PortfolioHero } from "@/routes/_authed/-home/hero/portfolio-hero";
import { readableNumbers, revealMasked } from "./helpers/readable-text";

const overview = vi.hoisted(() => ({ current: {} as object }));
vi.mock("@/lib/hooks/use-portfolio", () => ({ usePortfolio: () => ({ selectedId: "p1" }) }));
vi.mock("@/lib/queries/portfolio-overview-compose", () => ({
  usePortfolioOverview: () => overview.current,
}));
const { HeroIsland } = await import("@/routes/_authed/-home/hero");

afterEach(cleanup);

// Hero trend area has three states; the fake demo curve must never show next to a real figure.
// jsdom has zero container size so the chart renders nothing; the states are told apart by the
// `{spanDays}D` span badge (only with real history) and the empty-state sentence.
const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

const holdings: readonly HoldingLike[] = [
  { token: { symbol: "BTC" }, totalValue: 100, gain24h: { amount: 1, pct: 1 } },
];

function renderHero(series: HistoryPoint[], totalUsd: number, held = holdings) {
  return render(
    <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
      <PortfolioHero series={series} totalUsd={totalUsd} gain24h={null} holdings={held} />
    </IntlProvider>,
  );
}

const emptyText = () => screen.queryByText(messages.en.Overview.trendNeedsSecondSync);
// Span caption like "Last 11 days": only when hasHistory and the span is >= 1 day.
const spanBadge = () => screen.queryByText(/^Last \d+ days?$/);

describe("Hero trend area's three states", () => {
  it("(1) has history (>= 2 points) -> real curve, no empty-state sentence", () => {
    renderHero(
      [
        { t: T0 - 3 * DAY, total: 100 },
        { t: T0, total: 110 },
      ],
      110,
    );

    expect(spanBadge()?.textContent).toBe("Last 3 days");
    expect(emptyText()).toBeNull();
  });

  it("the span caption says what it is in Chinese too", () => {
    render(
      <IntlProvider locale="zh" messages={messages.zh} timeZone="UTC" now={new Date(T0)}>
        <PortfolioHero
          series={[
            { t: T0 - 29 * DAY, total: 100 },
            { t: T0, total: 110 },
          ]}
          totalUsd={110}
          gain24h={null}
          holdings={holdings}
        />
      </IntlProvider>,
    );
    expect(screen.getByText("近 29 天")).toBeTruthy();
  });

  it("(3) nothing yet (no holdings + total 0) -> flat baseline, no 'not enough data'", () => {
    // Nothing here can contradict a flat zero line, and the add-account prompt says enough.
    renderHero([], 0, []);

    expect(emptyText()).toBeNull();
    expect(spanBadge()).toBeNull();
  });

  it("no points but has holdings -> still explains, no decoration", () => {
    // Archive/import paths can yield an empty series with holdings; the test is "anything held".
    renderHero([], 110);

    expect(emptyText()).toBeTruthy();
  });

  it("negative net value -> explains, never draws the zero baseline", () => {
    // Why the check is `nothingYet`, not `totalUsd > 0`: a blown-up perp makes net value negative.
    renderHero([{ t: T0, total: -500 }], -500);

    expect(emptyText()).toBeTruthy();
  });

  it("dust holding worth exactly 0 -> explains, no decoration", () => {
    // Holding a position is not "nothing yet", even if it is worth nothing now.
    renderHero([], 0, [{ token: { symbol: "BTC" }, totalValue: 0, gain24h: null }]);

    expect(emptyText()).toBeTruthy();
  });

  it("trend still loading -> net value renders, no flash of the empty-state sentence", () => {
    // The curve is a non-suspending read; don't block the figure or flash 'not enough data'.
    render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
        <PortfolioHero series={[]} totalUsd={110} gain24h={null} holdings={holdings} loading />
      </IntlProvider>,
    );

    expect(screen.getByText(/top today/i)).toBeTruthy();
    expect(emptyText()).toBeNull();
    expect(spanBadge()).toBeNull();
  });
});

describe("Hero during the first sync", () => {
  it("accounts but no snapshot yet -> says syncing, never shows $0 as the net worth", () => {
    overview.current = { pending: true, totalUsd: 0, gain24h: null, holdings: [] };
    const { container } = render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
        <HeroIsland />
      </IntlProvider>,
    );

    expect(screen.getByText("Syncing…")).toBeTruthy();
    expect(container.textContent).not.toMatch(/\$0/);
  });
});

describe("Hero net worth figure", () => {
  it("a figure the formatter shortens (B, e19) is one figure, not an integer and a grey fraction", () => {
    for (const totalUsd of [1_170_000_000, 5.93e19]) {
      const { container } = renderHero([], totalUsd);
      const fractions = [...container.querySelectorAll("span")]
        .map((el) => el.textContent ?? "")
        .filter((text) => /^\.\d/.test(text));
      expect(fractions).toEqual([]);
      cleanup();
    }
    // A plain amount keeps its cents apart.
    const { container } = renderHero([], 1_234.5);
    const fractions = [...container.querySelectorAll("span")]
      .map((el) => el.textContent ?? "")
      .filter((text) => /^\.\d/.test(text));
    expect(fractions).toEqual([".50"]);
  });
});

describe("Hero 24h change", () => {
  it("over part of the total: names that part beside the figure", () => {
    const { container } = render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
        <PortfolioHero
          series={[]}
          totalUsd={7_254_757}
          gain24h={{ amount: -1_294.45, pct: -0.94, coveredUsd: 137_249.74 }}
          holdings={holdings}
        />
      </IntlProvider>,
    );
    expect(container.textContent).toContain("−$1,294.45 (−0.94%)");
    expect(container.textContent).toContain(
      "Over the $137,249.74 that has a value from 24h ago; accounts without one aren't in the 24h change.",
    );
  });

  it("not computable: the dash says why, as the sheets do", () => {
    const { container } = renderHero([], 1_000);
    expect(container.textContent).toContain("—24h change needs a value from 24h ago");
  });

  it("over everything: no note", () => {
    const { container } = render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
        <PortfolioHero
          series={[]}
          totalUsd={1_000}
          gain24h={{ amount: 10, pct: 1 }}
          holdings={holdings}
        />
      </IntlProvider>,
    );
    expect(container.textContent).not.toContain("that has a value from 24h ago");
  });
});

describe("Hero with balance privacy on", () => {
  it("net worth, 24h change and best/worst amounts are all masked; no dollar amount stays readable", () => {
    const held: readonly HoldingLike[] = [
      { token: { symbol: "BTC" }, totalValue: 1000, gain24h: { amount: 30, pct: 3 } },
      { token: { symbol: "ETH" }, totalValue: 234.5, gain24h: { amount: -12, pct: -5 } },
    ];
    const { container } = render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
        <BalancePrivacyProvider hideBalances>
          <PortfolioHero
            series={[]}
            totalUsd={1234.5}
            gain24h={{ amount: 18, pct: 1.48 }}
            holdings={held}
          />
        </BalancePrivacyProvider>
      </IntlProvider>,
    );

    const masked = revealMasked(container);
    // Best / worst read as percentages, which stay readable as everywhere else.
    expect(masked).toEqual(expect.arrayContaining(["$1,234.50", "+$18.00"]));
    const outside = container.cloneNode(true) as HTMLElement;
    for (const el of outside.querySelectorAll('[role="button"]')) el.remove();
    expect(outside.textContent).not.toMatch(/\$\d/);
    // "24h" names the change window, not an amount.
    expect(readableNumbers(container, ["24h"])).toEqual([]);
  });
});
