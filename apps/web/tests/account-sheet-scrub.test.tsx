import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, expect, it, vi } from "vitest";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type { AccountRow } from "@/routes/_authed/-accounts/list-rows";
import { scrubAcross } from "./helpers/scrub";

// The account sheet with its real value chart (account-detail-sheet.test.tsx stubs the chart).
const { getAccountHistory } = vi.hoisted(() => ({ getAccountHistory: vi.fn() }));
const never = () => new Promise(() => {});
vi.mock("@/lib/server/accounts", () => ({
  archiveAccount: vi.fn(),
  removeAccount: vi.fn(),
  renameAccount: vi.fn(),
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
vi.mock("@/components/holdings-cards", () => ({ AccountHoldingsCards: () => null }));

const { AccountDetailSheet } = await import("@/routes/_authed/-accounts/account-detail-sheet");

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 30, 12, 0);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const account: AccountRow = {
  id: "acc_1",
  label: "Main wallet",
  connectorId: "evm",
  archivedAt: null,
  valuesReady: true,
  totalUsd: 3_000,
  takenAt: T0 - 2 * DAY,
  balances: [],
  gain24h: null,
  needsCredentials: false,
  credsSafe: {},
  missingCreds: [],
  replaceableCreds: false,
  syncIssue: null,
  portfolioId: "p1",
  tags: [],
};

it("scrubbing the chart settles on the hovered point: no update loop, a bounded number of renders", async () => {
  // A clock that moves a minute between reads: a window start read on every render drifts by
  // more than the readout's resolution, which the chart cannot absorb.
  let tick = 0;
  vi.spyOn(Date, "now").mockImplementation(() => T0 + 60_000 * tick++);
  const errors = vi.spyOn(console, "error");
  getAccountHistory.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          rows: [
            { takenAt: T0 - 20 * DAY, totalUsd: 1_000 },
            { takenAt: T0 - 10 * DAY, totalUsd: 2_000 },
            { takenAt: T0 - 2 * DAY, totalUsd: 3_000 },
          ],
          live: null,
          sampled: false,
        }),
      ),
  );
  let commits = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <Profiler id="sheet" onRender={() => commits++}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(T0)}>
          <BalancePrivacyProvider hideBalances={false}>
            <AccountDetailSheet
              account={account}
              total={3_000}
              allTags={[]}
              tagLinks={[]}
              open
              onOpenChange={() => {}}
              onComplete={() => {}}
            />
          </BalancePrivacyProvider>
        </IntlProvider>
      </QueryClientProvider>
    </Profiler>,
  );
  const slider = await waitFor(() => screen.getByRole("slider", { name: "Portfolio value" }));
  commits = 0;

  scrubAcross(slider, [0.5, 0.7, 0.9, 0.6, 1]);
  await act(async () => {});

  // The last slot is the last sample, 2 days before T0.
  expect(screen.getByText(/Nov 28/)).toBeTruthy();
  expect(errors.mock.calls.flat().join(" ")).not.toMatch(/Maximum update depth/);
  // Each move costs a few commits (inspector, readout); a loop costs hundreds.
  expect(commits).toBeLessThan(40);

  fireEvent.click(screen.getByRole("tab", { name: "7D" }));
  await waitFor(() =>
    expect(getAccountHistory).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ range: "7d" }),
    }),
  );
  commits = 0;
  scrubAcross(slider, [0.3, 0.8, 1]);
  await act(async () => {});
  expect(errors.mock.calls.flat().join(" ")).not.toMatch(/Maximum update depth/);
  expect(commits).toBeLessThan(40);
});
