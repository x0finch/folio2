import { describe, expect, it } from "vitest";
import {
  accountShare,
  activeAccountsTotal,
  buildAccountRows,
  shareLabel,
  sortActiveAccounts,
} from "@/routes/_authed/-accounts/list-rows";

const account = (over: Partial<Parameters<typeof buildAccountRows>[0]["accounts"][number]> = {}) =>
  ({
    id: "a1",
    label: "Binance",
    connectorId: "binance",
    archivedAt: null,
    needsCredentials: false,
    credsSafe: {},
    ...over,
    // biome-ignore lint/suspicious/noExplicitAny: test double only supplies the fields assembly reads
  }) as any;

const build = (over: Partial<Parameters<typeof buildAccountRows>[0]> = {}) =>
  buildAccountRows({
    accounts: [account()],
    // biome-ignore lint/suspicious/noExplicitAny: test double
    holdings: { rows: [] } as any,
    allTags: [],
    tagLinks: [],
    ...over,
  });

describe("buildAccountRows", () => {
  it("holdings not loaded → valuesReady false, value is not a real 0", () => {
    const [row] = build({ holdings: undefined });
    expect(row.valuesReady).toBe(false);
  });

  it("account missing from holdings → value/last sync/holdings fall back to empty, row stays", () => {
    // Fallback for accounts with no snapshot yet. Archived accounts carry a frozen value (next test).
    const [row] = build({ accounts: [account({ archivedAt: 1700000000000 })] });
    expect(row.valuesReady).toBe(true);
    expect(row.totalUsd).toBe(0);
    expect(row.takenAt).toBeNull();
    expect(row.balances).toEqual([]);
    expect(row.archivedAt).toBe(1700000000000);
  });

  it("archived account has a frozen value in holdings → used as-is, not zeroed", () => {
    const [row] = build({
      accounts: [account({ archivedAt: 1700000000000 })],
      holdings: {
        rows: [
          { account: { id: "a1" }, totalUsd: 999, takenAt: 1690000000000, balances: [{ x: 1 }] },
        ],
        // biome-ignore lint/suspicious/noExplicitAny: test double
      } as any,
    });
    expect(row.archivedAt).toBe(1700000000000);
    expect(row.valuesReady).toBe(true);
    expect(row.totalUsd).toBe(999);
    expect(row.takenAt).toBe(1690000000000);
    expect(row.balances).toHaveLength(1);
  });

  it("account present in holdings → value and last sync come from it", () => {
    const [row] = build({
      holdings: {
        rows: [{ account: { id: "a1" }, totalUsd: 1234, takenAt: 42, balances: [{ x: 1 }] }],
        // biome-ignore lint/suspicious/noExplicitAny: test double
      } as any,
    });
    expect(row.totalUsd).toBe(1234);
    expect(row.takenAt).toBe(42);
    expect(row.balances).toHaveLength(1);
  });

  it("tags resolve by id; links to deleted tags are skipped (no ghost tags)", () => {
    const [row] = build({
      allTags: [{ id: "t1", name: "longterm", portfolioId: "p1" }],
      tagLinks: [
        { accountId: "a1", tagId: "t1" },
        { accountId: "a1", tagId: "ghost" },
        { accountId: "other", tagId: "t1" },
      ],
    });
    expect(row.tags).toEqual([{ id: "t1", name: "longterm" }]);
  });

  // Membership arrives with the account row (server filters by portfolio), so it is passed through.
  it("membership passes through from the account row", () => {
    expect(build({ accounts: [account({ portfolioId: "p9" })] })[0].portfolioId).toBe("p9");
  });
});

describe("sortActiveAccounts", () => {
  it("sorts by value descending (no special tiers)", () => {
    const rows = [
      { id: "a", totalUsd: 100 },
      { id: "b", totalUsd: 0 },
      { id: "c", totalUsd: 500 },
    ];
    expect(sortActiveAccounts(rows).map((r) => r.id)).toEqual(["c", "a", "b"]);
  });

  it("keeps relative order on equal values (stable)", () => {
    const rows = [
      { id: "x", totalUsd: 50 },
      { id: "y", totalUsd: 50 },
      { id: "z", totalUsd: 100 },
    ];
    expect(sortActiveAccounts(rows).map((r) => r.id)).toEqual(["z", "x", "y"]);
  });

  it("does not mutate the input (returns a new array)", () => {
    const rows = [
      { id: "a", totalUsd: 100 },
      { id: "c", totalUsd: 500 },
    ];
    const sorted = sortActiveAccounts(rows);
    expect(rows.map((r) => r.id)).toEqual(["a", "c"]); // input unchanged
    expect(sorted.map((r) => r.id)).toEqual(["c", "a"]);
  });
});

// Archived rows carry a frozen value, but the denominator must stay active accounts only.
describe("activeAccountsTotal and archived accounts", () => {
  it("archived accounts with a value stay out of the denominator", () => {
    expect(
      activeAccountsTotal([
        { totalUsd: 60, archivedAt: null },
        { totalUsd: 40, archivedAt: null },
        { totalUsd: 999, archivedAt: 1700000000000 },
      ]),
    ).toBe(100);
  });

  it("all archived → denominator 0 → share 0 (no divide-by-zero, no negatives)", () => {
    const total = activeAccountsTotal([
      { totalUsd: 999, archivedAt: 1 },
      { totalUsd: 111, archivedAt: 2 },
    ]);
    expect(total).toBe(0);
    expect(accountShare(999, total)).toBe(0);
  });
});

describe("accountShare", () => {
  it("share = account value / total", () => {
    expect(accountShare(25, 100)).toBeCloseTo(0.25, 6);
    expect(accountShare(100, 100)).toBeCloseTo(1, 6);
  });

  it("total 0 → 0 (avoid divide-by-zero)", () => {
    expect(accountShare(0, 0)).toBe(0);
    expect(accountShare(10, 0)).toBe(0);
  });

  it("negative total (defensive) → 0", () => {
    expect(accountShare(10, -5)).toBe(0);
  });
});

describe("activeAccountsTotal", () => {
  it("empty list → 0", () => {
    expect(activeAccountsTotal([])).toBe(0);
  });
});

describe("shareLabel", () => {
  it('>0 and <1 → "<1.0"', () => {
    expect(shareLabel(0.3)).toBe("<1.0");
    expect(shareLabel(0.99)).toBe("<1.0");
  });

  it('exactly 1 → "1.0" (not below 1)', () => {
    expect(shareLabel(1)).toBe("1.0");
  });

  it("≥1 → one decimal place", () => {
    expect(shareLabel(55.44)).toBe("55.4");
    expect(shareLabel(100)).toBe("100.0");
  });

  it('0 → "0.0" (not a positive below 1, formatted normally)', () => {
    expect(shareLabel(0)).toBe("0.0");
  });
});
