import type { AccountTagLink } from "@folio/db";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { useRelativeSyncedAt } from "@/lib/hooks/use-relative-synced-at";
import { messages } from "@/lib/i18n/messages";
import type { AccountHoldings, AccountListItem } from "@/lib/queries/accounts";
import { accountKeys, syncKeys, tagKeys } from "@/lib/queries/keys";
import type { SyncRoundView } from "@/lib/server/sync/status";
import { readableNumbers } from "./helpers/readable-text";

// Accounts page list. The sheet and add-account modal have their own tests and are stubbed here;
// we check what the page hands them.
const { navigate, routeSearch, holdingsView, portfolio } = vi.hoisted(() => ({
  navigate: vi.fn(),
  routeSearch: { current: {} as { focus?: string } },
  holdingsView: { current: (): unknown => undefined },
  portfolio: { current: "p1" },
}));

vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<object>()),
  getRouteApi: () => ({
    useSearch: () => routeSearch.current,
    useNavigate: () => navigate,
  }),
}));
vi.mock("@/lib/hooks/use-portfolio", () => ({
  usePortfolio: () => ({ selectedId: portfolio.current }),
}));
// Values layer: each test decides "arrived" (returns a view) or "in flight" (suspends).
vi.mock("@/lib/queries/account-holdings-compose", () => ({
  useAccountHoldingsView: () => holdingsView.current(),
}));
vi.mock("@/routes/_authed/-home/header-sync", () => ({
  HeaderSync: ({ action }: { action: { label: string; onClick: () => void } }) => (
    <button type="button" onClick={action.onClick}>
      {action.label}
    </button>
  ),
}));
vi.mock("@/routes/_authed/-accounts/account-detail-sheet", () => ({
  AccountDetailSheet: ({
    account,
    open,
    onOpenChange,
  }: {
    account: { label: string } | null;
    open: boolean;
    onOpenChange: (o: boolean) => void;
  }) =>
    open ? (
      <div data-testid="sheet">
        {account?.label}
        <button type="button" onClick={() => onOpenChange(false)}>
          close-sheet
        </button>
      </div>
    ) : null,
}));
vi.mock("@/routes/_authed/-accounts/add-account-modal", () => ({
  AddAccountModal: ({
    open,
    completeFor,
  }: {
    open: boolean;
    completeFor: { accountId: string; connectorId: string; credsSafe: object } | null;
  }) => (
    <div data-testid="add-modal">
      {open ? "add-open" : "add-closed"}
      {completeFor ? ` complete:${JSON.stringify(completeFor)}` : ""}
    </div>
  ),
}));
// Seeded queries never fetch; these only keep server fn modules from loading in jsdom.
const never = () => new Promise(() => {});
vi.mock("@/lib/server/accounts", () => ({
  listAccounts: vi.fn(never),
  getAccountHistory: vi.fn(never),
}));
vi.mock("@/lib/server/tags", () => ({ listTags: vi.fn(never), listAccountTags: vi.fn(never) }));
vi.mock("@/lib/server/preferences", () => ({ getCurrencyPreference: vi.fn(never) }));
vi.mock("@/lib/server/connectors", () => ({
  listConnectors: vi.fn(never),
  getConnectorCredentialSpecs: vi.fn(never),
}));
vi.mock("@/lib/server/holdings", () => ({ getTokenValueHistory: vi.fn(never) }));
vi.mock("@/lib/server/manual-tokens", () => ({ getManualAccount: vi.fn(never) }));
vi.mock("@/lib/server/portfolio", () => ({ getSnapshots: vi.fn(never) }));
vi.mock("@/lib/server/sync", () => ({ getSyncRound: vi.fn(never) }));

const { Accounts } = await import("@/routes/_authed/-accounts");

const HOUR = 3_600_000;
const NOW = Date.now();

const acct = (over: Partial<AccountListItem> & { id: string; label: string }): AccountListItem =>
  ({
    connectorId: "evm",
    archivedAt: null,
    needsCredentials: false,
    credsSafe: {},
    portfolioId: "p1",
    ...over,
  }) as AccountListItem;

const holdingRow = (id: string, totalUsd: number, takenAt: number | null = NOW - HOUR) => ({
  account: { id },
  totalUsd,
  takenAt,
  balances: [],
  gain24h: null,
});

function mount(
  accounts: AccountListItem[],
  tagLinks: AccountTagLink[] = [],
  opts: { hide?: boolean; round?: SyncRoundView } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (opts.round) client.setQueryData(syncKeys.round("p1"), opts.round);
  client.setQueryData(accountKeys.list("p1"), accounts);
  client.setQueryData(tagKeys.list("p1"), [{ id: "t1", name: "cold", portfolioId: "p1" }]);
  client.setQueryData(tagKeys.accountLinks("p1"), tagLinks);
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(NOW)}>
        {opts.hide ? (
          <BalancePrivacyProvider hideBalances>
            <Accounts />
          </BalancePrivacyProvider>
        ) : (
          <Accounts />
        )}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

// Each row is a <button> (the whole row opens the sheet).
const rowButton = (label: string) => screen.getByText(label).closest("button") as HTMLButtonElement;

// jsdom elements lack scrollIntoView → record which row was scrolled to.
let scrolled: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
  routeSearch.current = {};
  portfolio.current = "p1";
  holdingsView.current = () => ({ rows: [] }) satisfies AccountHoldings;
});

describe("list", () => {
  it("active accounts sorted by value descending", async () => {
    holdingsView.current = () => ({
      rows: [holdingRow("a", 100), holdingRow("b", 5_000), holdingRow("c", 900)],
    });
    mount([
      acct({ id: "a", label: "Small" }),
      acct({ id: "b", label: "Big" }),
      acct({ id: "c", label: "Mid" }),
    ]);

    await screen.findByText("Big");
    const order = ["Small", "Big", "Mid"]
      .map((l) => ({ l, top: [...document.querySelectorAll("button")].indexOf(rowButton(l)) }))
      .sort((x, y) => x.top - y.top)
      .map((x) => x.l);
    expect(order).toEqual(["Big", "Mid", "Small"]);
  });

  it("each active row shows its share of the active total; an archived value stays out of it", async () => {
    holdingsView.current = () => ({
      rows: [holdingRow("a", 300), holdingRow("b", 100), holdingRow("z", 600)],
    });
    mount([
      acct({ id: "a", label: "Big" }),
      acct({ id: "b", label: "Small" }),
      acct({ id: "z", label: "Old", archivedAt: Date.UTC(2025, 0, 2) }),
    ]);

    await screen.findByText("Big");
    expect(within(rowButton("Big")).getByText("75.0%")).toBeTruthy();
    expect(within(rowButton("Small")).getByText("25.0%")).toBeTruthy();
  });

  it("hide balances on: no account value or 24h change is readable, shares stay", async () => {
    holdingsView.current = () => ({
      rows: [
        { ...holdingRow("a", 3_000), gain24h: { amount: 45, pct: 1.5 } },
        { ...holdingRow("b", 1_000), gain24h: { amount: -12.5, pct: -1.2 } },
        holdingRow("z", 600),
      ],
    });
    const { container } = mount(
      [
        acct({ id: "a", label: "Big" }),
        acct({ id: "b", label: "Small" }),
        acct({ id: "z", label: "Old", archivedAt: Date.UTC(2025, 0, 2) }),
      ],
      [],
      { hide: true },
    );

    await screen.findByText("Big");
    expect(within(rowButton("Big")).getByText("75.0%")).toBeTruthy();
    // Sync times, the archive date and the section count are not amounts.
    const notAmounts = ["1 hour ago", "Jan 2, 2025", "Archived (1)"];
    expect(readableNumbers(container, notAmounts)).toEqual([]);
  });

  it("archived accounts collapse into the archived section", async () => {
    mount([
      acct({ id: "a", label: "Live one" }),
      acct({ id: "z", label: "Old one", archivedAt: Date.UTC(2025, 0, 2) }),
    ]);

    await screen.findByText("Live one");
    const archived = screen.getByText("Archived (1)").closest("details") as HTMLElement;
    expect(within(archived).getByText("Old one")).toBeTruthy();
    expect(within(archived).queryByText("Live one")).toBeNull();
    // Archived rows show a static date, not relative time.
    expect(within(archived).getByText("Sealed Jan 2, 2025")).toBeTruthy();
  });

  it("no accounts → empty state, whose 'Add one' opens the add-account modal", async () => {
    mount([]);
    await screen.findByText(/No accounts yet\./);

    fireEvent.click(screen.getByRole("button", { name: "Add one" }));

    expect(screen.getByTestId("add-modal").textContent).toBe("add-open");
  });

  it("values not loaded → list renders in original order, value slot not 0", async () => {
    holdingsView.current = () => {
      throw new Promise(() => {}); // suspend: values in flight
    };
    mount([acct({ id: "a", label: "First" }), acct({ id: "b", label: "Second" })]);

    await screen.findByText("First");
    expect(screen.getByText("Second")).toBeTruthy();
    expect(screen.queryByText(/\$0/)).toBeNull();
  });

  it("values not loaded → statuses already known (missing creds / manual / archive date) render immediately", async () => {
    holdingsView.current = () => {
      throw new Promise(() => {}); // suspend: values in flight
    };
    mount([
      acct({ id: "x", label: "My CEX", connectorId: "binance", needsCredentials: true }),
      acct({ id: "m", label: "Cash", connectorId: "manual" }),
      acct({ id: "z", label: "Old one", archivedAt: Date.UTC(2025, 0, 2) }),
    ]);

    await screen.findByText("My CEX");
    expect(
      within(rowButton("My CEX")).getByText("Missing credentials · click to add"),
    ).toBeTruthy();
    // The row names the state as the sync popover does, in both languages.
    for (const locale of ["en", "zh"] as const) {
      const { Accounts, Sync } = messages[locale];
      expect(Accounts.completePrompt.startsWith(Sync.missingCredentials)).toBe(true);
    }
    expect(within(rowButton("Cash")).getByText("Live")).toBeTruthy();
    expect(within(rowButton("Old one")).getByText("Sealed Jan 2, 2025")).toBeTruthy();
  });
});

describe("row status line", () => {
  it("manual account → 'live'; never synced → 'never synced'", async () => {
    holdingsView.current = () => ({
      rows: [holdingRow("m", 10, null), holdingRow("n", 20, null)],
    });
    mount([
      acct({ id: "m", label: "Cash", connectorId: "manual" }),
      acct({ id: "n", label: "Fresh wallet" }),
    ]);

    await screen.findByText("Fresh wallet");
    expect(within(rowButton("Cash")).getByText("Live")).toBeTruthy();
    expect(within(rowButton("Fresh wallet")).getByText("Never synced")).toBeTruthy();
  });

  it("manual account whose holdings all stand at the user's own price (no market price) → not 'live'", async () => {
    const balance = (id: string, selfPrice: number | null) => ({
      id,
      amount: 1,
      usdValue: 100,
      kind: "spot",
      selfPrice,
      metaJson: null,
    });
    holdingsView.current = () => ({
      rows: [
        { ...holdingRow("c", 100, null), balances: [balance("c1", 100)] },
        { ...holdingRow("m", 200, null), balances: [balance("m1", 100), balance("m2", null)] },
      ],
    });
    mount([
      acct({ id: "c", label: "Custom coin", connectorId: "manual" }),
      acct({ id: "m", label: "Mixed", connectorId: "manual" }),
    ]);

    await screen.findByText("Custom coin");
    expect(within(rowButton("Custom coin")).getByText("At your prices")).toBeTruthy();
    expect(within(rowButton("Custom coin")).queryByText("Live")).toBeNull();
    expect(within(rowButton("Mixed")).getByText("Live")).toBeTruthy();
  });

  it("missing creds → clicking 'add credentials' hands the account to the creds modal, sheet stays closed", async () => {
    mount([
      acct({
        id: "x",
        label: "Binance",
        connectorId: "binance",
        needsCredentials: true,
        credsSafe: { apiKey: "ab…yz" },
      }),
    ]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Missing credentials · click to add" }),
    );

    expect(screen.getByTestId("add-modal").textContent).toContain(
      `complete:${JSON.stringify({ accountId: "x", connectorId: "binance", label: "Binance", credsSafe: { apiKey: "ab…yz" }, completing: true })}`,
    );
    expect(screen.queryByTestId("sheet")).toBeNull();
  });

  it("missing creds → Enter on 'add credentials' also opens the creds modal, sheet stays closed", async () => {
    mount([
      acct({
        id: "x",
        label: "Binance",
        connectorId: "binance",
        needsCredentials: true,
      }),
    ]);

    fireEvent.keyDown(
      await screen.findByRole("button", { name: "Missing credentials · click to add" }),
      {
        key: "Enter",
      },
    );

    expect(screen.getByTestId("add-modal").textContent).toContain('complete:{"accountId":"x"');
    expect(screen.queryByTestId("sheet")).toBeNull();
  });

  it("while the round has not settled the account, its row says syncing, not 'Synced now'", async () => {
    // The snapshot is written a moment before the round settles the account.
    holdingsView.current = () => ({ rows: [holdingRow("x", 500, NOW)] });
    const round = {
      roundId: "r1",
      state: "running",
      trigger: "manual",
      startedAt: NOW - 5_000,
      finishedAt: null,
      total: 1,
      settled: 0,
      synced: 0,
      failed: [],
      needsKeys: 0,
      skipped: 0,
      current: "Main",
      unresolved: 0,
      error: null,
      statuses: { x: "pending" },
    } satisfies SyncRoundView;
    mount([acct({ id: "x", label: "Main" })], [], { round });

    expect(await within(rowButton("Main")).findByText("Syncing…")).toBeTruthy();
    expect(within(rowButton("Main")).queryByText(/Synced/)).toBeNull();
  });

  it("a label that mounts later reads the same clock as the rows already on screen", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      holdingsView.current = () => ({ rows: [holdingRow("x", 500, NOW - 100_000)] });
      mount([acct({ id: "x", label: "Main" })]);
      expect(await within(rowButton("Main")).findByText("Synced 2 minutes ago")).toBeTruthy();

      // The sync pill's panel opens a minute later and reads the same snapshot.
      vi.setSystemTime(NOW + 60_000);
      function PillLabel() {
        return <span data-testid="pill">{useRelativeSyncedAt()(NOW - 100_000)}</span>;
      }
      render(
        <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(NOW)}>
          <PillLabel />
        </IntlProvider>,
      );
      expect(screen.getByTestId("pill").textContent).toBe("3 minutes ago");
      expect(within(rowButton("Main")).getByText("Synced 3 minutes ago")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("under a minute old: no count of seconds, which the once-a-minute clock would freeze; a minute on it moves", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      holdingsView.current = () => ({ rows: [holdingRow("x", 500, NOW - 36_000)] });
      mount([acct({ id: "x", label: "Main" })]);
      expect(await within(rowButton("Main")).findByText("Synced just now")).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(within(rowButton("Main")).getByText("Synced 2 minutes ago")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("key rejected → the row says how old its data is and why, and that line opens the creds modal", async () => {
    holdingsView.current = () => ({ rows: [holdingRow("x", 500, NOW - 3 * 24 * HOUR)] });
    mount([
      acct({
        id: "x",
        label: "Main",
        connectorId: "binance",
        needsCredentials: true,
        syncIssue: { at: NOW, failure: { tier: "auth", upstream: "Binance", status: 401 } },
      }),
    ]);

    const line = await screen.findByRole("button", {
      name: "Synced 3 days ago · Binance rejected the API key (401)",
    });
    expect(within(rowButton("Main")).getByText("Warning")).toBeTruthy();
    fireEvent.click(line);

    expect(screen.getByTestId("add-modal").textContent).toContain('complete:{"accountId":"x"');
    expect(screen.queryByTestId("sheet")).toBeNull();
  });

  it("last sync failed or left a wallet unread → the row warns with the data's age and the reason", async () => {
    holdingsView.current = () => ({
      rows: [holdingRow("down", 500, NOW - 2 * HOUR), holdingRow("part", 400)],
    });
    mount([
      acct({
        id: "down",
        label: "Down",
        connectorId: "binance",
        syncIssue: { at: NOW, failure: { tier: "unavailable", upstream: "Binance", status: 503 } },
      }),
      acct({
        id: "part",
        label: "Part",
        connectorId: "binance",
        syncIssue: {
          at: NOW,
          failure: { tier: "unavailable", upstream: "Binance", status: 500 },
          wallets: [{ name: "USDⓈ-M Futures", since: NOW - 2 * HOUR }],
        },
      }),
    ]);

    await screen.findByText("Down");
    expect(
      within(rowButton("Down")).getByText("Synced 2 hours ago · Binance is not responding (503)"),
    ).toBeTruthy();
    expect(
      within(rowButton("Part")).getByText("Synced 1 hour ago · USDⓈ-M Futures not updated"),
    ).toBeTruthy();
    expect(within(rowButton("Part")).getByText("Warning")).toBeTruthy();
  });
});

describe("opening the sheet and modals", () => {
  it("clicking a row opens the sheet for that account; closing hides it", async () => {
    mount([acct({ id: "a", label: "Alpha" }), acct({ id: "b", label: "Beta" })]);

    await screen.findByText("Beta");
    fireEvent.click(rowButton("Beta"));
    expect(within(screen.getByTestId("sheet")).getByText("Beta")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "close-sheet" }));
    expect(screen.queryByTestId("sheet")).toBeNull();
  });

  it("an account moved to another portfolio does not reopen its sheet when that portfolio is opened", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(accountKeys.list("p1"), [
      acct({ id: "a", label: "Alpha" }),
      acct({ id: "b", label: "Beta" }),
    ]);
    for (const p of ["p1", "p2"]) {
      client.setQueryData(tagKeys.list(p), []);
      client.setQueryData(tagKeys.accountLinks(p), []);
    }
    const tree = () => (
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(NOW)}>
          <Accounts />
        </IntlProvider>
      </QueryClientProvider>
    );
    const r = render(tree());
    await screen.findByText("Alpha");
    fireEvent.click(rowButton("Alpha"));
    expect(screen.getByTestId("sheet")).toBeTruthy();

    // Moved to p2: it leaves this list, then the user switches to p2, where it is.
    act(() => {
      client.setQueryData(accountKeys.list("p1"), [acct({ id: "b", label: "Beta" })]);
      client.setQueryData(accountKeys.list("p2"), [
        acct({ id: "a", label: "Alpha", portfolioId: "p2" }),
      ]);
    });
    portfolio.current = "p2";
    r.rerender(tree());
    await screen.findAllByText("Alpha");
    expect(screen.queryByTestId("sheet")).toBeNull();
  });

  it("clicking a row in the archived section also opens that account's sheet", async () => {
    mount([
      acct({ id: "a", label: "Alpha" }),
      acct({ id: "z", label: "Old one", archivedAt: Date.UTC(2025, 0, 2) }),
    ]);

    await screen.findByText("Old one");
    fireEvent.click(rowButton("Old one"));
    expect(within(screen.getByTestId("sheet")).getByText("Old one")).toBeTruthy();
  });

  it("header + button → opens the add-account modal", async () => {
    mount([acct({ id: "a", label: "Alpha" })]);
    expect(screen.getByTestId("add-modal").textContent).toContain("add-closed");

    fireEvent.click(screen.getByRole("button", { name: "Add account" }));

    expect(screen.getByTestId("add-modal").textContent).toContain("add-open");
  });
});

describe("?focus=<id> one-shot command", () => {
  it("scrolls to that row, then strips focus from the URL (replace, no scroll reset)", async () => {
    routeSearch.current = { focus: "b" };
    mount([acct({ id: "a", label: "Alpha" }), acct({ id: "b", label: "Beta" })]);

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(scrolled).toEqual(["account-row-b"]);
    const arg = navigate.mock.calls[0]?.[0];
    expect(arg).toMatchObject({ replace: true, resetScroll: false });
    expect(arg.search({ focus: "b", portfolio: "p9" })).toEqual({
      focus: undefined,
      portfolio: "p9",
    });
  });

  it("row no longer in the list → no scroll, but focus is still stripped", async () => {
    routeSearch.current = { focus: "gone" };
    mount([acct({ id: "a", label: "Alpha" })]);

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(scrolled).toEqual([]);
  });
});
