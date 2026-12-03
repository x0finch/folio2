import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import type { SyncRoundView, SyncStatusSummary } from "@/lib/server/sync/status";

//
//
vi.mock("@/lib/server/connectors", () => ({
  listConnectors: vi.fn(async () => ({})),
  getConnectorCredentialSpecs: vi.fn(),
}));
vi.mock("@/lib/server/sync", () => ({
  getSyncRound: vi.fn(),
}));

const { SyncPanel, hasAttention } = await import("@/components/sync-status");

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

const summary = (over: Partial<SyncStatusSummary> = {}): SyncStatusSummary => ({
  accounts: Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, label: `Acc ${i}` })),
  total: 13,
  attention: [],
  lastSyncedAt: NOW - 2 * MINUTE,
  dataStale: false,
  ...over,
});

const round = (over: Partial<SyncRoundView> = {}): SyncRoundView => ({
  roundId: "r1",
  state: "done",
  trigger: "manual",
  startedAt: NOW - 30_000,
  finishedAt: NOW - 1_000,
  total: 9,
  settled: 9,
  synced: 9,
  failed: [],
  needsKeys: 0,
  skipped: 0,
  current: null,
  unresolved: 0,
  error: null,
  statuses: {},
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function mount(props: {
  summary: SyncStatusSummary;
  round: SyncRoundView | null;
  startError?: string | null;
  locale?: "en" | "zh";
}) {
  const locale = props.locale ?? "en";
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(NOW)}>
        <SyncPanel
          summary={props.summary}
          round={props.round}
          startError={props.startError ?? null}
          onSync={() => {}}
          onPick={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return container.textContent ?? "";
}

describe("three-segment counts", () => {
  it("all succeeded: the this-round row has only the synced segment, counting only accounts that sync", () => {
    const text = mount({ summary: summary(), round: round() });
    expect(text).toContain("This round");
    expect(text).toContain("9 synced");
    expect(text).toContain("All synced");
    expect(text).not.toContain("failed");
    expect(text).not.toContain("need keys");
    expect(text).not.toContain("Sources");
  });

  it("all three segments present: each count stands alone, none swallows another", () => {
    const text = mount({
      summary: summary(),
      round: round({
        synced: 6,
        needsKeys: 2,
        failed: [{ accountId: "a1", label: "OKX main", failure: { tier: "internal" } }],
      }),
    });
    expect(text).toContain("6 synced");
    expect(text).toContain("1 failed");
    expect(text).toContain("2 need keys");
  });

  it('accounts skipped by the automatic round get their own "N skipped" segment', () => {
    const text = mount({ summary: summary(), round: round({ synced: 5, skipped: 4 }) });
    expect(text).toContain("5 synced");
    expect(text).toContain("4 skipped");
  });

  it('no round at all: no "this round" row, no x/y or "N synced"; the source count (manual included) instead', () => {
    const text = mount({ summary: summary(), round: null });
    expect(text).not.toContain("This round");
    expect(text).not.toMatch(/\d+\s*(synced|failed|need keys)/);
    expect(text).not.toMatch(/\d+\s*\/\s*\d+/);
    expect(text).toContain("2 minutes ago");
    expect(text).toContain("Sources");
    expect(text).toContain("13");
  });

  it("archived mid-round: the synced segment is clamped by the accounts that sync, never 9 synced / 8 sources", () => {
    const s = summary({
      accounts: Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, label: `Acc ${i}` })),
      total: 12,
    });
    const text = mount({ summary: s, round: round({ synced: 9, settled: 9 }) });
    expect(text).toContain("8 synced");
    expect(text).not.toContain("9 synced");
  });

  it("every account that syncs failed: the outcome adds up to the progress it followed, and a manual account is not one of them", () => {
    // Five that sync next to a manual one: "0 / 5" while running, so never "1 synced · 5 failed" after.
    const five = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: `Acc ${i}` }));
    const failed = five.map((a) => ({
      accountId: a.id,
      label: a.label,
      failure: { tier: "unavailable" as const, upstream: "Binance" },
    }));
    const running = mount({
      summary: summary({ accounts: five }),
      round: round({ state: "running", finishedAt: null, total: 5, settled: 0, synced: 0 }),
    });
    expect(running).toContain("0 / 5");
    const done = mount({
      summary: summary({ accounts: five }),
      round: round({ total: 5, settled: 5, synced: 0, failed }),
    });
    expect(done).toContain("5 failed");
    expect(done).not.toContain("synced ·");
    expect(done).not.toMatch(/\d+ synced/);
  });

  it("syncing: `x / N` and who is syncing, not the post-finalize row", () => {
    const text = mount({
      summary: summary(),
      round: round({
        state: "running",
        finishedAt: null,
        settled: 3,
        synced: 3,
        current: "Kraken",
      }),
    });
    expect(text).toContain("3 / 9");
    expect(text).toContain("Now syncing");
    expect(text).toContain("Kraken");
    expect(text).toContain("Syncing");
    expect(text).not.toContain("This round");
  });
});

describe("last updated", () => {
  it("while syncing it is still the last successful sync time, not —", () => {
    const text = mount({
      summary: summary(),
      round: round({ state: "running", finishedAt: null, settled: 1 }),
    });
    expect(text).toContain("2 minutes ago");
    expect(text).not.toContain("—");
  });

  it("snapshot newer than now (just stored, clock not ticked): clamped to now, never a future tense", () => {
    const text = mount({ summary: summary({ lastSyncedAt: NOW + 2 * MINUTE }), round: round() });
    expect(text).toContain("now");
    expect(text).not.toContain("in 2 minutes");
  });

  it('never synced: says "Never"', () => {
    expect(mount({ summary: summary({ lastSyncedAt: null }), round: null })).toContain("Never");
  });
});

describe("the part where something went wrong", () => {
  it("failures appear one by one: account name + a short reason worded per tier", () => {
    const text = mount({
      summary: summary(),
      round: round({
        synced: 6,
        failed: [
          {
            accountId: "a1",
            label: "OKX main",
            failure: { tier: "auth", upstream: "OKX", status: 401 },
          },
          {
            accountId: "a2",
            label: "cold",
            failure: { tier: "refused", upstream: "Blockbook", status: 400 },
          },
          { accountId: "a3", label: "Bybit", failure: { tier: "rate-limited", upstream: "Bybit" } },
          { accountId: "a4", label: "old", failure: { tier: "internal" } },
        ],
      }),
    });
    expect(text).toContain("Failed this round");
    expect(text).toContain("OKX main");
    expect(text).toContain("OKX rejected the API key (401)");
    expect(text).toContain("Blockbook refused the request (400)");
    expect(text).toContain("Rate limited by Bybit — the next sync tries again");
    expect(text).toContain("Sync failed");
  });

  it("the reason is worded in the reader's language", () => {
    const text = mount({
      summary: summary(),
      round: round({
        failed: [
          {
            accountId: "a2",
            label: "cold",
            failure: { tier: "unavailable", upstream: "Blockbook", status: 503 },
          },
        ],
      }),
      locale: "zh",
    });
    expect(text).toContain("Blockbook 没有响应 (503)");
  });

  it("whole round did not run: the message stays on the panel, badge turns amber", () => {
    const text = mount({
      summary: summary(),
      round: round({ synced: 0, error: "listAccounts blew up" }),
    });
    expect(text).toContain("listAccounts blew up");
    expect(text).toContain("Needs attention");
    expect(text).not.toContain("All synced");
  });

  it('interrupted: says "last round did not finish", badge turns amber', () => {
    const text = mount({
      summary: summary(),
      round: round({ state: "interrupted", finishedAt: null, settled: 2, synced: 2 }),
    });
    expect(text).toContain("stopped partway");
    expect(text).toContain("Needs attention");
  });

  it("start sync failed: a separate line, not impersonating an account failure", () => {
    const text = mount({ summary: summary(), round: null, startError: "sync failed: 401" });
    expect(text).toContain("Couldn't start the sync");
    expect(text).toContain("sync failed: 401");
    expect(text).toContain("Needs attention");
  });

  it("sources needing attention are still listed one by one", () => {
    const text = mount({
      summary: summary({
        attention: [
          {
            id: "z",
            label: "Zerion",
            connectorId: "evm",
            kind: "missing-credentials",
            takenAt: null,
            issue: null,
          },
        ],
      }),
      round: round(),
    });
    expect(text).toContain("Missing credentials");
  });
});

describe("an account the row warns about", () => {
  const partial = {
    id: "a1",
    label: "Main Binance",
    connectorId: "binance" as const,
    kind: "partial" as const,
    takenAt: NOW,
    issue: {
      at: NOW,
      failure: { tier: "unavailable" as const, upstream: "Binance", status: 500 },
      wallets: [{ name: "USDⓈ-M Futures", wallet: "perp" }],
    },
  };

  it("a sync that left a wallet unread is counted as partly updated, not synced, and the pill needs attention", () => {
    const text = mount({
      summary: summary({ attention: [partial] }),
      round: round({ statuses: { a0: "synced", a1: "synced" } }),
    });
    expect(text).toContain("8 synced");
    expect(text).toContain("1 partly updated");
    expect(text).toContain("Perps not updated");
    expect(text).toContain("Needs attention");
    expect(text).not.toContain("All synced");
  });

  it("a rejected key says so, not that credentials are missing", () => {
    const text = mount({
      summary: summary({
        attention: [
          {
            ...partial,
            kind: "missing-credentials",
            issue: { at: NOW, failure: { tier: "auth", upstream: "Binance", status: 401 } },
          },
        ],
      }),
      round: round(),
    });
    expect(text).toContain("Binance rejected the API key (401)");
    expect(text).not.toContain("Missing credentials");
  });

  it("a failure the account keeps is listed once, worded like its row, with the time it is tried again", () => {
    const retryAt = Date.UTC(2023, 10, 14, 22, 14);
    const failure = { tier: "rate-limited" as const, upstream: "Binance", status: 429 };
    const text = mount({
      summary: summary({
        attention: [{ ...partial, kind: "failed", issue: { at: NOW, failure, retryAt } }],
      }),
      round: round({ failed: [{ accountId: "a1", label: "Main Binance", failure }] }),
    });
    expect(text).toContain("Rate limited by Binance (429) — trying again at 10:14 PM");
    expect(text).not.toContain("the next sync tries again");
    expect(text).not.toContain("Failed this round");
  });

  it("wallet names follow the tabs in Chinese", () => {
    const text = mount({
      summary: summary({ attention: [partial] }),
      round: round(),
      locale: "zh",
    });
    expect(text).toContain("永续 未更新");
  });
});

describe("hasAttention", () => {
  it('no round at all: false (never synced is not "something wrong", that goes through the list)', () => {
    expect(hasAttention(summary(), null)).toBe(false);
  });

  it("summary list non-empty: true", () => {
    expect(
      hasAttention(
        summary({
          attention: [
            {
              id: "z",
              label: "Z",
              connectorId: "evm",
              kind: "missing-credentials",
              takenAt: null,
              issue: null,
            },
          ],
        }),
        round(),
      ),
    ).toBe(true);
  });

  it("this round has failures: true (the summary cannot see such failures: the account often still has an old snapshot and complete credentials)", () => {
    expect(
      hasAttention(
        summary(),
        round({ failed: [{ accountId: "a1", label: "OKX", failure: { tier: "internal" } }] }),
      ),
    ).toBe(true);
  });

  it("overall data too old (dataStale): true, even with empty attention, which is exactly the hole of the green pill bug", () => {
    expect(hasAttention(summary({ dataStale: true }), round())).toBe(true);
  });
});
