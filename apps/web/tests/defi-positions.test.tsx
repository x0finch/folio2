import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { type DefiGroup, type DefiRow, mergeDefiGroups } from "@/lib/core/account-view";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import { DefiPositions } from "@/routes/_authed/-home/holdings/defi";
import { readableNumbers, revealMasked } from "./helpers/readable-text";

// DeFi positions (home DeFi tab and account sheet). The beUI hover Popover keeps its detail in the DOM
// while closed (just inert), so tests read that DOM directly.

afterEach(cleanup);

function wrap(ui: ReactNode, hide?: boolean) {
  const tree = (
    <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
      {ui}
    </IntlProvider>
  );
  return render(
    hide == null ? (
      tree
    ) : (
      <BalancePrivacyProvider hideBalances={hide}>{tree}</BalancePrivacyProvider>
    ),
  );
}

const row = (
  id: string,
  symbol: string,
  amount: number,
  usdValue: number,
  role?: string,
): DefiRow => ({
  id,
  symbol,
  amount,
  usdValue,
  positionType: role,
});

const aave: DefiGroup = {
  protocol: "Aave",
  gain24h: { amount: 12, pct: 1.5 },
  rows: [
    row("1", "GHO", 843, 843, "deposit"),
    row("2", "WETH", 0.24, 600, "deposit"),
    row("3", "GHO", 219, -219, "loan"),
  ],
};

// Protocol row's ValueDelta: line 1 value, line 2 delta.
const protocolRow = (name: string) =>
  screen.getByText(name, { selector: ".truncate" }).parentElement?.parentElement as HTMLElement;
const valueLines = (name: string) =>
  [...(protocolRow(name).lastElementChild?.children ?? [])].map((e) => e.textContent);

const detail = (container: HTMLElement) => container.querySelector("[role=dialog]") as HTMLElement;

describe("protocol row", () => {
  it("net subtotal = assets − debts; 24h delta with sign and percent", () => {
    wrap(<DefiPositions groups={[aave]} />);
    expect(valueLines("Aave")).toEqual(["$1,224.00", "+$12.00 1.50%"]);
  });

  it("24h not computable → `—`, not blank", () => {
    wrap(<DefiPositions groups={[{ ...aave, gain24h: null }]} />);
    expect(valueLines("Aave")).toEqual(["$1,224.00", "—"]);
  });

  it("24h still loading → skeleton, not a dash", () => {
    wrap(<DefiPositions groups={[{ ...aave, gain24h: null }]} gainPending />);
    expect(valueLines("Aave")[1]).not.toBe("—");
    expect(protocolRow("Aave").querySelector("[data-slot=skeleton]")).toBeTruthy();
  });

  it("one row per protocol, largest net value first", () => {
    const { container } = wrap(
      <DefiPositions groups={[aave, { protocol: "Lido", rows: [row("x", "stETH", 1, 3000)] }]} />,
    );
    const names = [...container.querySelectorAll(".truncate")].map((e) => e.textContent);
    expect(names).toEqual(["Lido", "Aave"]); // $3,000 before $1,224
  });
});

describe("composition bar and detail", () => {
  it("bar labels each role; the bar's accessible label is the protocol name", () => {
    const { container } = wrap(<DefiPositions groups={[aave]} />);
    const labels = [...container.querySelectorAll("[data-lab]")].map((e) => e.textContent);
    expect(labels).toEqual(["Deposit", "Loan"]);
    expect(screen.getByRole("button", { name: "Aave" })).toBeTruthy();
  });

  it("detail groups legs by role; debt legs show − on amount and value", () => {
    const { container } = wrap(<DefiPositions groups={[aave]} />);
    const text = detail(container).textContent ?? "";
    expect(text).toContain("843 GHO$843.00");
    expect(text).toContain("0.24 WETH$600.00");
    expect(text).toContain("−219 GHO−$219.00");
    // Role order: deposit first (legs sorted by |usd| desc, first-seen role first).
    expect(text.indexOf("Deposit")).toBeLessThan(text.indexOf("Loan"));
  });

  it("merged from two accounts → each leg says whose it is; one account → no names", () => {
    const merged = mergeDefiGroups([
      { account: { label: "Main" }, defi: [{ protocol: "Aave", rows: [row("1", "GHO", 1, 1)] }] },
      { account: { label: "Cold" }, defi: [{ protocol: "Aave", rows: [row("2", "GHO", 2, 2)] }] },
    ]);
    const { container, unmount } = wrap(<DefiPositions groups={merged} />);
    const text = detail(container).textContent ?? "";
    expect(text).toContain("1 GHO · Main");
    expect(text).toContain("2 GHO · Cold");
    unmount();

    const single = mergeDefiGroups([
      { account: { label: "Main" }, defi: [{ protocol: "Aave", rows: [row("1", "GHO", 1, 1)] }] },
    ]);
    const alone = wrap(<DefiPositions groups={single} />);
    expect(detail(alone.container).textContent).not.toContain("Main");
  });
});

describe("role names", () => {
  it("roles the upstreams name are said in the UI language; one it has no word for stays as sent", () => {
    const pools: DefiGroup = {
      protocol: "Uniswap V3",
      gain24h: null,
      rows: [
        row("1", "USDC", 500, 500, "Liquidity Pool"),
        row("2", "UNI", 10, 80, "Vesting"),
        row("3", "XYZ", 1, 5, "Moon Farming"),
      ],
    };
    const { container } = render(
      <IntlProvider locale="zh" messages={messages.zh} timeZone="UTC">
        <DefiPositions groups={[pools]} />
      </IntlProvider>,
    );
    const roles = [...container.querySelectorAll("[data-lab]")].map((el) => el.textContent);
    expect(roles).toEqual(["流动性池", "线性解锁", "Moon Farming"]);
    expect(detail(container).textContent).toContain("流动性池");
    expect(detail(container).textContent).not.toContain("Liquidity Pool");
  });
});

describe("privacy", () => {
  it("on → every leg's amount and value in the detail are masked", () => {
    const { container } = wrap(<DefiPositions groups={[aave]} />, true);
    expect(readableNumbers(container)).toEqual([]);
    expect(revealMasked(detail(container))).toEqual([
      "843 GHO",
      "$843.00",
      "0.24 WETH",
      "$600.00",
      "−219 GHO",
      "−$219.00",
    ]);
    expect(readableNumbers(container)).toEqual([]);
  });
});
