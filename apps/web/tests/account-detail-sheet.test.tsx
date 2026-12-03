import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rangeSince } from "@/lib/core/history-range";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import { accountKeys, portfolioKeys } from "@/lib/queries/keys";
import type { AccountRow } from "@/routes/_authed/-accounts/list-rows";
import { readableNumbers } from "./helpers/readable-text";

// Account detail sheet: header, overflow menu and inline rename.
// The chart and holdings list are stubbed; we only check what the sheet hands them.
const {
  archiveAccount,
  removeAccount,
  renameAccount,
  getAccountHistory,
  syncAccountAndWait,
  toastError,
  toastSuccess,
  toastMessage,
} = vi.hoisted(() => ({
  archiveAccount: vi.fn(),
  removeAccount: vi.fn(),
  renameAccount: vi.fn(),
  getAccountHistory: vi.fn(),
  syncAccountAndWait: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastMessage: vi.fn(),
}));

const never = () => new Promise(() => {});
vi.mock("@/lib/server/accounts", () => ({
  archiveAccount,
  removeAccount,
  renameAccount,
  getAccountHistory,
  listAccounts: vi.fn(never),
}));
vi.mock("@/lib/server/connectors", () => ({
  listConnectors: vi.fn(never),
  getConnectorCredentialSpecs: vi.fn(never),
}));
vi.mock("@/lib/server/holdings", () => ({ getTokenValueHistory: vi.fn(never) }));
vi.mock("@/lib/server/manual-tokens", () => ({ getManualAccount: vi.fn(never) }));
vi.mock("@/lib/server/preferences", () => ({ getCurrencyPreference: vi.fn(never) }));
vi.mock("@/lib/queries/account-sync", () => ({ syncAccountAndWait }));
vi.mock("@folio/ui", async (orig) => ({
  ...(await orig<object>()),
  toast: { error: toastError, success: toastSuccess, message: toastMessage },
}));
vi.mock("@/routes/_authed/-home/hero/trend-panel", () => ({
  TrendPanel: () => null,
  TREND_BAND: "relative h-32",
}));
vi.mock("@/components/holdings-cards", () => ({
  AccountHoldingsCards: ({ accountNote }: { accountNote?: { title: string }[] }) => (
    <div data-testid="holdings-cards">{accountNote?.map((n) => n.title).join(",")}</div>
  ),
}));
vi.mock("@/components/manual-tokens-panel", () => ({
  ManualTokensPanel: ({ accountId }: { accountId: string }) => (
    <div data-testid="manual-panel">{accountId}</div>
  ),
}));
vi.mock("@/components/portfolio-picker-modal", () => ({
  PortfolioPickerModal: (p: { open: boolean; accountId: string; currentPortfolioId: string }) =>
    p.open ? <div data-testid="move-modal">{`${p.accountId}@${p.currentPortfolioId}`}</div> : null,
}));
vi.mock("@/components/account-tags-modal", () => ({
  AccountTagsModal: (p: {
    open: boolean;
    portfolioTags: { id: string }[];
    attachedTagIds: string[];
    tagAccountCounts: Record<string, number>;
  }) =>
    p.open ? (
      <div data-testid="tags-modal">
        {JSON.stringify({
          tags: p.portfolioTags.map((t) => t.id),
          attached: p.attachedTagIds,
          counts: p.tagAccountCounts,
        })}
      </div>
    ) : null,
}));

const { AccountDetailSheet } = await import("@/routes/_authed/-accounts/account-detail-sheet");

const HOUR = 3_600_000;
const NOW = Date.now();
const SEALED = Date.UTC(2025, 0, 2);

const row = (over: Partial<AccountRow> = {}): AccountRow => ({
  id: "acc_1",
  label: "Main wallet",
  connectorId: "evm",
  archivedAt: null,
  valuesReady: true,
  totalUsd: 500,
  takenAt: NOW - HOUR,
  balances: [],
  gain24h: { amount: 12.34, pct: 1.5 },
  needsCredentials: false,
  credsSafe: {},
  missingCreds: [],
  replaceableCreds: false,
  syncIssue: null,
  portfolioId: "p1",
  tags: [],
  ...over,
});

const TAGS = [
  { id: "t1", name: "cold", portfolioId: "p1" },
  { id: "t2", name: "hot", portfolioId: "p1" },
  { id: "tX", name: "other", portfolioId: "p2" },
];
const LINKS = [
  { accountId: "acc_1", tagId: "t1" },
  { accountId: "acc_2", tagId: "t1" },
  { accountId: "acc_2", tagId: "t2" },
];

function mount(account: AccountRow, opts: { total?: number; hide?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = vi.fn();
  const onComplete = vi.fn();
  const utils = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(NOW)}>
        <BalancePrivacyProvider hideBalances={opts.hide ?? false}>
          <AccountDetailSheet
            account={account}
            total={opts.total ?? 1_000}
            allTags={TAGS as never}
            tagLinks={LINKS as never}
            open
            onOpenChange={onOpenChange}
            onComplete={onComplete}
          />
        </BalancePrivacyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...utils, client, onOpenChange, onComplete };
}

// The menu opens on hover; clicking the trigger also opens it (the touch path).
async function menuItem(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  return (await screen.findByRole("button", { name })) as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  getAccountHistory.mockResolvedValue({ rows: [], live: null, sampled: false });
});

describe("header", () => {
  it("active account: name, 24h change, share, last sync", async () => {
    mount(row());
    expect(screen.getByText("Main wallet")).toBeTruthy();
    expect(screen.getByText(/1\.50%/)).toBeTruthy();
    expect(screen.getByText(/50\.0% of total/)).toBeTruthy();
    expect(screen.getByText(/Synced/)).toBeTruthy();
  });

  it("hide balances on: neither the value nor the 24h change is readable; share and percent stay", () => {
    mount(row({ totalUsd: 1_234.5 }), { hide: true });
    expect(screen.getByText(/1\.50%/)).toBeTruthy();
    // The range tabs and the "24h" window label are labels, not amounts.
    expect(readableNumbers(document.body, ["7D", "30D", "1Y", "1 hour ago", "24h"])).toEqual([]);
  });

  it("the account's note reaches its holdings", () => {
    mount(row({ note: [{ title: "Wallets not synced: Earn", content: [] }] }));
    expect(screen.getByTestId("holdings-cards").textContent).toBe("Wallets not synced: Earn");
  });

  it("archived: shows the archived badge and date, no 24h or share", () => {
    mount(row({ archivedAt: SEALED }));
    expect(screen.getByText("Archived")).toBeTruthy();
    expect(screen.getByText(/Sealed Jan 2, 2025/)).toBeTruthy();
    expect(screen.queryByText(/of total/)).toBeNull();
    expect(screen.queryByText(/1\.50%/)).toBeNull();
  });

  it("24h loss → amount gets the minus sign, percent shows magnitude only", () => {
    mount(row({ gain24h: { amount: -12.34, pct: -1.5 } }));
    expect(screen.getByText(/1\.50%/)).toBeTruthy();
    expect(screen.queryByText(/-1\.50%/)).toBeNull();
  });

  it("archived manual account → shows the archive date, not 'live'", () => {
    mount(row({ connectorId: "manual", archivedAt: SEALED }));
    expect(screen.getByText(/Sealed Jan 2, 2025/)).toBeTruthy();
    expect(screen.queryByText(/Live/)).toBeNull();
  });

  it("manual account → 'live', holdings use the manual panel", () => {
    mount(row({ connectorId: "manual" }));
    expect(screen.getByText(/Live/)).toBeTruthy();
    expect(screen.getByTestId("manual-panel").textContent).toBe("acc_1");
    expect(screen.queryByTestId("holdings-cards")).toBeNull();
  });

  it("never synced → 'never synced', holdings use the generic card", () => {
    mount(row({ takenAt: null }));
    expect(screen.getByText(/Never synced/)).toBeTruthy();
    expect(screen.getByTestId("holdings-cards")).toBeTruthy();
  });

  it("24h expected but not computable → shows —", () => {
    mount(row({ gain24h: null }));
    expect(screen.getByText("—")).toBeTruthy();
  });

  it("missing creds: no 24h; 'add credentials' hands back this account", () => {
    const account = row({ needsCredentials: true });
    const { onComplete } = mount(account);
    expect(screen.queryByText(/1\.50%/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Missing credentials · click to add" }));

    expect(onComplete).toHaveBeenCalledWith(account);
  });

  it("key rejected: says why, and 'update credentials' hands back this account", () => {
    const account = row({
      connectorId: "binance",
      needsCredentials: true,
      syncIssue: { at: NOW, failure: { tier: "auth", upstream: "Binance", status: 401 } },
    });
    const { onComplete } = mount(account);
    expect(screen.getByText("Binance rejected the API key (401)")).toBeTruthy();
    expect(screen.queryByText("Missing credentials · click to add")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Update credentials" }));

    expect(onComplete).toHaveBeenCalledWith(account);
  });

  it("a wallet left unread: names it and how old its balances are", () => {
    mount(
      row({
        connectorId: "binance",
        syncIssue: {
          at: NOW,
          failure: { tier: "unavailable", upstream: "Binance", status: 500 },
          wallets: [{ name: "Earn", since: NOW - 5 * HOUR }],
        },
      }),
    );
    expect(screen.getByText("Earn not updated")).toBeTruthy();
    expect(screen.getByText("Earn last read 5 hours ago")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update credentials" })).toBeNull();
  });

  it("values not loaded → skeleton: no sync time, holdings or share", () => {
    mount(row({ valuesReady: false }));
    expect(screen.queryByText(/Synced/)).toBeNull();
    // Value slot is a skeleton: no 24h line (that would treat the placeholder 0 as real).
    expect(screen.queryByText(/1\.50%/)).toBeNull();
    expect(screen.queryByText(/of total/)).toBeNull();
    expect(screen.queryByTestId("holdings-cards")).toBeNull();
  });
});

describe("value history window", () => {
  it("active account: defaults to 30 days, passes account and connector", async () => {
    mount(row());
    await waitFor(() => expect(getAccountHistory).toHaveBeenCalled());
    const data = getAccountHistory.mock.calls[0]?.[0].data;
    expect(data).toMatchObject({ accountId: "acc_1", range: "30d", connectorId: "evm" });
    // Start is relative to now, not anchored at a past moment.
    expect(
      Math.abs((data.since as number) - (rangeSince("30d", Date.now()) as number)),
    ).toBeLessThan(60_000);
  });

  it("archived account: window counts back from the archive moment", async () => {
    mount(row({ archivedAt: SEALED }));
    await waitFor(() => expect(getAccountHistory).toHaveBeenCalled());
    expect(getAccountHistory.mock.calls[0]?.[0].data.since).toBe(rangeSince("30d", SEALED));
  });

  it("switching to 7D refetches with a 7-day window", async () => {
    mount(row());
    await waitFor(() => expect(getAccountHistory).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("tab", { name: "7D" }));

    await waitFor(() =>
      expect(getAccountHistory).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ accountId: "acc_1", range: "7d" }),
      }),
    );
  });
});

describe("overflow menu: sync", () => {
  it("success → syncs this account and toasts synced", async () => {
    syncAccountAndWait.mockResolvedValue({ ok: true });
    const { client } = mount(row());
    fireEvent.click(await menuItem("Sync"));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Synced 1 account."));
    expect(syncAccountAndWait).toHaveBeenCalledWith(client, "acc_1");
  });

  it("skipped for missing creds → tells the user creds are missing", async () => {
    syncAccountAndWait.mockResolvedValue({
      ok: false,
      skipped: true,
      skipReason: "missing-credentials",
    });
    mount(row());
    fireEvent.click(await menuItem("Sync"));

    await waitFor(() =>
      expect(toastMessage).toHaveBeenCalledWith(
        "Nothing synced — this account is still missing credentials.",
      ),
    );
  });

  it("failure → shows the reason worded from the upstream's name, tier and status", async () => {
    syncAccountAndWait.mockResolvedValue({
      ok: false,
      skipped: false,
      failure: { tier: "rate-limited", upstream: "Binance", status: 429 },
    });
    mount(row());
    fireEvent.click(await menuItem("Sync"));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Rate limited by Binance — the next sync tries again (429)",
      ),
    );
  });

  it("request itself fails (network) → generic failure copy", async () => {
    syncAccountAndWait.mockRejectedValue(new Error("network"));
    mount(row());
    fireEvent.click(await menuItem("Sync"));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Sync failed."));
  });

  it("an account with a secret can always get new credentials from the menu", async () => {
    const account = row({ connectorId: "binance", replaceableCreds: true });
    const { onComplete } = mount(account);
    fireEvent.click(await menuItem("Update credentials"));
    expect(onComplete).toHaveBeenCalledWith(account);
  });

  it("no secret to replace, or archived → no 'update credentials' item", async () => {
    const first = mount(row({ replaceableCreds: false }));
    await menuItem("Sync");
    expect(screen.queryByRole("button", { name: "Update credentials" })).toBeNull();
    first.unmount();
    mount(row({ connectorId: "binance", replaceableCreds: true, archivedAt: SEALED }));
    await menuItem("Unarchive");
    expect(screen.queryByRole("button", { name: "Update credentials" })).toBeNull();
  });

  it("manual account has no sync item", async () => {
    mount(row({ connectorId: "manual" }));
    await menuItem("Archive");
    expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
  });

  it("sync is disabled for archived accounts", async () => {
    mount(row({ archivedAt: SEALED }));
    expect((await menuItem("Sync")).disabled).toBe(true);
  });
});

describe("overflow menu: archive / tags / move", () => {
  it("active account → archive", async () => {
    archiveAccount.mockResolvedValue(undefined);
    mount(row());
    fireEvent.click(await menuItem("Archive"));
    await waitFor(() =>
      expect(archiveAccount).toHaveBeenCalledWith({ data: { accountId: "acc_1", archived: true } }),
    );
  });

  it("archived account → item becomes unarchive", async () => {
    archiveAccount.mockResolvedValue(undefined);
    mount(row({ archivedAt: SEALED }));
    fireEvent.click(await menuItem("Unarchive"));
    await waitFor(() =>
      expect(archiveAccount).toHaveBeenCalledWith({
        data: { accountId: "acc_1", archived: false },
      }),
    );
  });

  it("archive failure → error toast", async () => {
    archiveAccount.mockRejectedValue(new Error("boom"));
    mount(row());
    fireEvent.click(await menuItem("Archive"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Action failed."));
  });

  it("tags → modal gets this portfolio's tags, the account's tags and per-tag account counts", async () => {
    mount(row());
    fireEvent.click(await menuItem("Tags"));
    expect(JSON.parse(screen.getByTestId("tags-modal").textContent ?? "")).toEqual({
      tags: ["t1", "t2"],
      attached: ["t1"],
      counts: { t1: 2, t2: 1 },
    });
  });

  it("move → portfolio picker gets this account and its current portfolio", async () => {
    mount(row());
    fireEvent.click(await menuItem("Move to…"));
    expect(screen.getByTestId("move-modal").textContent).toBe("acc_1@p1");
  });
});

describe("delete", () => {
  it("Escape with the menu open → closes only the menu; a second Escape closes the sheet", async () => {
    const { onOpenChange } = mount(row());
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.focus(trigger); // the keyboard path opens the hover menu

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  async function confirmDelete() {
    fireEvent.click(await menuItem("Delete"));
    await screen.findByText(/Delete this account\?/);
    const buttons = screen.getAllByRole("button", { name: "Delete" });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
  }

  it("cancel in the confirmation → closes it, no delete", async () => {
    mount(row());
    fireEvent.click(await menuItem("Delete"));
    await screen.findByText(/Delete this account\?/);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByText(/Delete this account\?/)).toBeNull());
    expect(removeAccount).not.toHaveBeenCalled();
  });

  it("confirm → deletes this account, closes the sheet, and the account list and totals reload", async () => {
    removeAccount.mockResolvedValue(undefined);
    const { onOpenChange, client } = mount(row());
    const list = accountKeys.list("p1");
    const totals = portfolioKeys.snapshots("p1", NOW);
    client.setQueryData(list, []);
    client.setQueryData(totals, []);
    await waitFor(() => expect(getAccountHistory).toHaveBeenCalled());
    const historyCalls = getAccountHistory.mock.calls.length;
    await confirmDelete();

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(removeAccount).toHaveBeenCalledWith({ data: { accountId: "acc_1" } });
    await waitFor(() => expect(client.getQueryState(list)?.isInvalidated).toBe(true));
    expect(client.getQueryState(totals)?.isInvalidated).toBe(true);
    // Its own history is not asked for again: the id is gone ("account not found" in the console).
    expect(getAccountHistory.mock.calls.length).toBe(historyCalls);
  });

  it("delete failure → error toast, sheet stays open", async () => {
    removeAccount.mockRejectedValue(new Error("boom"));
    const { onOpenChange } = mount(row());
    await confirmDelete();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Action failed."));
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("inline rename", () => {
  async function rename(to: string) {
    fireEvent.click(screen.getByText("Main wallet"));
    const input = (await screen.findByDisplayValue("Main wallet")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: to } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  }

  it("rename → writes the new name and exits edit mode on success", async () => {
    renameAccount.mockResolvedValue(undefined);
    mount(row());
    await rename("Cold storage");

    await waitFor(() =>
      expect(renameAccount).toHaveBeenCalledWith({
        data: { accountId: "acc_1", label: "Cold storage" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
  });

  it("rename failure → error toast and stays in the input", async () => {
    renameAccount.mockRejectedValue(new Error("boom"));
    mount(row());
    await rename("Cold storage");

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Action failed."));
    expect(screen.getByDisplayValue("Cold storage")).toBeTruthy();
  });
});
