import type { AccountSafe, SyncRoundAccount, SyncRoundRecord } from "@folio/db";
import { describe, expect, it } from "vitest";
import type { AccountSnapshotEntry as AccountSnapshot } from "@/lib/core/portfolio";
import {
  dataFreshness,
  isDataStale,
  isSyncDue,
  SYNC_DUE_MS,
  SYNC_WARN_MS,
} from "@/lib/core/sync-status";
import { deriveSyncStatus } from "@/lib/core/sync-summary";
import type { AccountListItem } from "@/lib/queries/accounts";
import {
  accountSyncStatus,
  isSyncableAccount,
  STALE_SYNC_MS,
  type SyncAccountInput,
  summarizeSync,
  syncRoundView,
} from "@/lib/server/sync/status";

// Pure: fed lastSyncedAt + now, asserts exact boundaries without reading the wall clock.
const NOW = 1_700_000_000_000;
const SUMMARY_NOW = 5_000;

const acc = (over: Partial<SyncAccountInput>): SyncAccountInput => ({
  id: crypto.randomUUID(),
  label: "wallet",
  connectorId: "evm",
  archivedAt: null,
  complete: true,
  takenAt: 1000,
  ...over,
});

describe("summarizeSync", () => {
  it("all synced: list is empty", () => {
    const s = summarizeSync([acc({ takenAt: 1000 }), acc({ takenAt: 2000 })], SUMMARY_NOW);
    expect(s.total).toBe(2);
    expect(s.attention).toEqual([]);
  });

  it("a never-synced account is not ok, even with complete creds", () => {
    const s = summarizeSync(
      [
        acc({ id: "a", label: "regression evm", takenAt: null }),
        acc({ id: "b", label: "H1", takenAt: 1000 }),
      ],
      SUMMARY_NOW,
    );
    expect(s.total).toBe(2);
    expect(s.attention).toEqual([
      {
        id: "a",
        label: "regression evm",
        connectorId: "evm",
        kind: "never-synced",
        takenAt: null,
        issue: null,
      },
    ]);
  });

  it("lists incomplete-cred accounts and drops them from ok", () => {
    const s = summarizeSync(
      [acc({ id: "a", label: "Zerion", complete: false }), acc({ id: "b", label: "OKX" })],
      SUMMARY_NOW,
    );
    expect(s.total).toBe(2);
    expect(s.attention.map((a) => [a.id, a.kind])).toEqual([["a", "missing-credentials"]]);
  });

  it("reports missing creds once, not twice, when it also never synced", () => {
    const s = summarizeSync([acc({ id: "a", complete: false, takenAt: null })], SUMMARY_NOW);
    expect(s.attention.map((a) => a.kind)).toEqual(["missing-credentials"]);
  });

  it("excludes archived accounts from every tally", () => {
    const s = summarizeSync(
      [acc({ id: "a", takenAt: 100 }), acc({ id: "z", archivedAt: 5, complete: false })],
      SUMMARY_NOW,
    );
    expect(s.total).toBe(1);
    expect(s.accounts).toEqual([{ id: "a", label: "wallet" }]);
    expect(s.attention).toEqual([]);
    expect(s.lastSyncedAt).toBe(100);
  });

  it("takes the newest snapshot time across active accounts", () => {
    const s = summarizeSync(
      [acc({ takenAt: 100 }), acc({ takenAt: 300 }), acc({ takenAt: null })],
      SUMMARY_NOW,
    );
    expect(s.lastSyncedAt).toBe(300);
  });

  it("lastSyncedAt is null when no active account has ever synced", () => {
    const s = summarizeSync([acc({ takenAt: null }), acc({ takenAt: null })], SUMMARY_NOW);
    expect(s.lastSyncedAt).toBeNull();
  });

  describe("stale", () => {
    const now = 1_000_000_000_000;
    const old = (over: Partial<SyncAccountInput>) => acc({ takenAt: now - 1000, ...over });

    it("just past the threshold: listed, but still counts as ok (has data, merely old)", () => {
      const s = summarizeSync(
        [old({ id: "a", label: "OKX", takenAt: now - STALE_SYNC_MS - 1 })],
        now,
      );
      expect(s.attention.map((a) => [a.id, a.kind])).toEqual([["a", "stale"]]);
    });

    it("exactly at the threshold: not stale yet (boundary excluded)", () => {
      const s = summarizeSync([old({ takenAt: now - STALE_SYNC_MS })], now);
      expect(s.attention).toEqual([]);
    });

    it("list sorted by severity: missing credentials, never synced, stale", () => {
      const s = summarizeSync(
        [
          old({ id: "stale", takenAt: now - 10 * STALE_SYNC_MS }),
          old({ id: "never", takenAt: null }),
          old({ id: "creds", complete: false }),
        ],
        now,
      );
      expect(s.attention.map((a) => a.id)).toEqual(["creds", "never", "stale"]);
      expect(s.total).toBe(3);
    });

    it("within a tier the older comes first", () => {
      const s = summarizeSync(
        [
          old({ id: "newer", takenAt: now - 2 * STALE_SYNC_MS }),
          old({ id: "oldest", takenAt: now - 9 * STALE_SYNC_MS }),
        ],
        now,
      );
      expect(s.attention.map((a) => a.id)).toEqual(["oldest", "newer"]);
    });

    it("missing credentials is not also reported as stale: an account appears once", () => {
      const s = summarizeSync(
        [old({ id: "a", complete: false, takenAt: now - 10 * STALE_SYNC_MS })],
        now,
      );
      expect(s.attention.map((a) => a.kind)).toEqual(["missing-credentials"]);
    });

    it("archived accounts are not listed (they do not sync)", () => {
      const s = summarizeSync([old({ archivedAt: 1, takenAt: now - 10 * STALE_SYNC_MS })], now);
      expect(s.attention).toEqual([]);
      expect(s.total).toBe(0);
    });
  });

  describe("dataStale (overall data too old)", () => {
    const WARN = 26 * 60 * 60 * 1000;
    const now = 1_000_000_000_000;

    it("latest snapshot older than 26 hours: dataStale, even with no account in attention", () => {
      const s = summarizeSync([acc({ takenAt: now - 42 * 60 * 60 * 1000 })], now);
      expect(s.attention).toEqual([]);
      expect(s.dataStale).toBe(true);
    });

    it("latest snapshot within 26 hours: not stale, even if another account is very old", () => {
      const s = summarizeSync(
        [acc({ id: "new", takenAt: now - 1000 }), acc({ id: "old", takenAt: now - WARN - 1 })],
        now,
      );
      expect(s.dataStale).toBe(false);
    });

    it("never synced: not stale (left to the never-synced entry, no double warning)", () => {
      const s = summarizeSync([acc({ takenAt: null })], now);
      expect(s.dataStale).toBe(false);
    });
  });

  describe("manual accounts", () => {
    it('manual accounts only: counts as one source, but "sync now" has nothing to sync', () => {
      const s = summarizeSync([acc({ connectorId: "manual", takenAt: null })], SUMMARY_NOW);
      expect(s.total).toBe(1);
      expect(s.accounts).toEqual([]);
      expect(s.attention).toEqual([]);
    });

    it('not listed as "never synced": it does not sync at all', () => {
      const s = summarizeSync(
        [acc({ id: "m", connectorId: "manual", takenAt: null }), acc({ id: "c", takenAt: 1000 })],
        SUMMARY_NOW,
      );
      expect(s.attention).toEqual([]);
      expect(s.total).toBe(2);
      expect(s.accounts.map((a) => a.id)).toEqual(["c"]);
    });

    it('its takenAt does not pollute "last updated"', () => {
      const s = summarizeSync(
        [acc({ connectorId: "manual", takenAt: 4000 }), acc({ takenAt: 100 })],
        SUMMARY_NOW,
      );
      expect(s.lastSyncedAt).toBe(100);
    });
  });
});

describe("dataFreshness", () => {
  it("never synced → never", () => {
    expect(dataFreshness(null, NOW)).toBe("never");
  });

  it("exactly 1 hour → still fresh (boundary exclusive)", () => {
    expect(dataFreshness(NOW - SYNC_DUE_MS, NOW)).toBe("fresh");
  });

  it("just past 1 hour, under 26 → syncDue", () => {
    expect(dataFreshness(NOW - SYNC_DUE_MS - 1, NOW)).toBe("syncDue");
  });

  it("exactly 26 hours → still syncDue (boundary exclusive)", () => {
    expect(dataFreshness(NOW - SYNC_WARN_MS, NOW)).toBe("syncDue");
  });

  it("just past 26 hours → stale", () => {
    expect(dataFreshness(NOW - SYNC_WARN_MS - 1, NOW)).toBe("stale");
  });

  it("future timestamp (clock skew) → fresh, not treated as expired", () => {
    expect(dataFreshness(NOW + 60 * 60 * 1000, NOW)).toBe("fresh");
  });
});

describe("isDataStale (pill turns amber)", () => {
  it("true only in the stale tier", () => {
    expect(isDataStale(null, NOW)).toBe(false); // never-synced is handled by attention, not here
    expect(isDataStale(NOW - SYNC_DUE_MS - 1, NOW)).toBe(false); // syncDue doesn't turn amber
    expect(isDataStale(NOW - SYNC_WARN_MS - 1, NOW)).toBe(true);
  });
});

describe("isSyncDue (auto-run a round)", () => {
  it("never synced also counts as due (a new user needs a first round)", () => {
    expect(isSyncDue(null, NOW)).toBe(true);
  });

  it("over 1 hour (stale included) is due; within 1 hour is not", () => {
    expect(isSyncDue(NOW - SYNC_DUE_MS, NOW)).toBe(false);
    expect(isSyncDue(NOW - SYNC_DUE_MS - 1, NOW)).toBe(true);
    expect(isSyncDue(NOW - SYNC_WARN_MS - 1, NOW)).toBe(true);
  });

  it("future timestamp is not due", () => {
    expect(isSyncDue(NOW + 1, NOW)).toBe(false);
  });
});

const HOUR = 60 * 60 * 1000;

describe("accountSyncStatus", () => {
  it("missing creds wins (even right after a sync) → needsCreds", () => {
    expect(accountSyncStatus({ needsCredentials: true, takenAt: NOW - HOUR }, NOW)).toBe(
      "needsCreds",
    );
  });

  it("no snapshot (takenAt=null) and creds complete → never", () => {
    expect(accountSyncStatus({ needsCredentials: false, takenAt: null }, NOW)).toBe("never");
  });

  // Threshold is 3 days: syncing is manual, and this also drives the header badge's amber state.
  it("synced too long ago (past threshold) → stale", () => {
    expect(
      accountSyncStatus({ needsCredentials: false, takenAt: NOW - STALE_SYNC_MS - 1 }, NOW),
    ).toBe("stale");
  });

  it("exactly at the threshold → still fresh (stale only when strictly past)", () => {
    expect(accountSyncStatus({ needsCredentials: false, takenAt: NOW - STALE_SYNC_MS }, NOW)).toBe(
      "fresh",
    );
  });
});

type A = Pick<AccountSafe, "archivedAt" | "connectorId">;
const a = (over: Partial<A>): A => ({ archivedAt: null, connectorId: "bitcoin", ...over });

describe("isSyncableAccount", () => {
  it("active non-manual accounts are syncable", () => {
    expect(isSyncableAccount(a({ connectorId: "bitcoin" }))).toBe(true);
    expect(isSyncableAccount(a({ connectorId: "evm" }))).toBe(true);
  });

  it("manual is not a sync source → excluded", () => {
    expect(isSyncableAccount(a({ connectorId: "manual" }))).toBe(false);
  });

  it("archived accounts excluded (even non-manual)", () => {
    expect(isSyncableAccount(a({ connectorId: "bitcoin", archivedAt: 123 }))).toBe(false);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const BTC = "token-btc";

const listAccount = (over: Partial<AccountListItem> = {}): AccountListItem =>
  ({
    id: "a1",
    label: "CEX",
    connectorId: "binance",
    archivedAt: null,
    needsCredentials: false,
    portfolioId: "pf-1",
    credsSafe: {},
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }) as AccountListItem;

const snapshot = (accountId: string, takenAt: number): AccountSnapshot => ({
  accountId,
  takenAt,
  totalUsd: 100,
  balances: [{ id: "b1", amount: 1, usdValue: 100, kind: "token", tokenId: BTC, metaJson: null }],
});

describe("deriveSyncStatus", () => {
  it("missing creds and stale data both need attention", () => {
    const accounts = [
      listAccount({ id: "fresh", label: "Just synced" }),
      listAccount({ id: "stale", label: "Long unsynced" }),
      listAccount({ id: "creds", label: "Missing creds", needsCredentials: true }),
    ];
    const snapshots = [snapshot("fresh", NOW), snapshot("stale", NOW - 30 * DAY)];
    const out = deriveSyncStatus(accounts, snapshots, NOW);

    expect(out.total).toBe(3);
    expect(out.attention.map((a) => [a.label, a.kind])).toEqual([
      ["Missing creds", "missing-credentials"],
      ["Long unsynced", "stale"],
    ]);
    expect(out.lastSyncedAt).toBe(NOW);
  });

  it("an account whose last sync failed or left wallets unread needs attention, with the issue its row shows", () => {
    const partial = {
      at: NOW,
      failure: { tier: "unavailable" as const, upstream: "Binance", status: 500 },
      wallets: [{ name: "USDⓈ-M Futures", wallet: "perp" }],
    };
    const rejected = {
      at: NOW,
      failure: { tier: "auth", upstream: "Binance", status: 401 },
    } as const;
    const limited = { at: NOW, failure: { tier: "rate-limited", upstream: "Binance" } } as const;
    const accounts = [
      listAccount({ id: "ok", label: "Fine", syncIssue: null }),
      listAccount({ id: "partial", label: "Half", syncIssue: partial }),
      listAccount({ id: "limited", label: "Limited", syncIssue: limited }),
      listAccount({ id: "key", label: "Bad key", needsCredentials: true, syncIssue: rejected }),
    ];
    const out = deriveSyncStatus(
      accounts,
      accounts.map((a) => snapshot(a.id, NOW)),
      NOW,
    );
    expect(out.attention.map((a) => [a.label, a.kind, a.issue])).toEqual([
      ["Bad key", "missing-credentials", rejected],
      ["Limited", "failed", limited],
      ["Half", "partial", partial],
    ]);
  });

  it("never-synced account → last sync time is null, not 1970", () => {
    const out = deriveSyncStatus([listAccount({ id: "never", label: "Never synced" })], [], NOW);

    expect(out.lastSyncedAt).toBeNull();
    expect(out.attention.map((a) => a.kind)).toEqual(["never-synced"]);
  });
});

const roundAccount = (label: string, over: Partial<SyncRoundAccount> = {}): SyncRoundAccount => ({
  label,
  status: "pending",
  ...over,
});

const record = (over: Partial<SyncRoundRecord> = {}): SyncRoundRecord => ({
  roundId: "r1",
  portfolioId: "pf-1",
  trigger: "manual",
  startedAt: NOW - 5_000,
  finishedAt: null,
  accounts: {
    "acc-1": roundAccount("Binance"),
    "acc-2": roundAccount("Kraken"),
    "acc-3": roundAccount("Bybit"),
  },
  expiresAt: NOW + 120_000,
  ...over,
});

describe("round status", () => {
  it("not finalized, heartbeat alive: running", () => {
    expect(syncRoundView(record(), NOW).state).toBe("running");
  });

  it("finalized: finished (even long past the retention period)", () => {
    const view = syncRoundView(record({ finishedAt: NOW - 1_000, expiresAt: NOW - 500 }), NOW);
    expect(view.state).toBe("done");
  });

  it("not finalized and heartbeat lost: interrupted", () => {
    expect(syncRoundView(record({ expiresAt: NOW - 1 }), NOW).state).toBe("interrupted");
  });

  it("counts as lost at the expiry instant (`<=`, same rule as the round-opening coverage check)", () => {
    expect(syncRoundView(record({ expiresAt: NOW }), NOW).state).toBe("interrupted");
  });
});

describe("three-segment counts", () => {
  it("the three segments are independent: failed is not synced, missing credentials is not failed", () => {
    const view = syncRoundView(
      record({
        finishedAt: NOW,
        accounts: {
          "acc-1": roundAccount("Binance", { status: "synced" }),
          "acc-2": roundAccount("Kraken", {
            status: "failed",
            failure: { tier: "auth", upstream: "Kraken", status: 401 },
          }),
          "acc-3": roundAccount("Bybit", { status: "needs-keys" }),
        },
      }),
      NOW,
    );
    expect(view.synced).toBe(1);
    expect(view.needsKeys).toBe(1);
    expect(view.failed).toEqual([
      {
        accountId: "acc-2",
        label: "Kraken",
        failure: { tier: "auth", upstream: "Kraken", status: 401 },
      },
    ]);
  });

  it("skipped is its own segment, counts into settled, not mixed into synced/failed", () => {
    const view = syncRoundView(
      record({
        finishedAt: NOW,
        accounts: {
          "acc-1": roundAccount("Binance", { status: "synced" }),
          "acc-2": roundAccount("Kraken", { status: "skipped" }),
          "acc-3": roundAccount("Bybit", { status: "skipped" }),
        },
      }),
      NOW,
    );
    expect(view.synced).toBe(1);
    expect(view.skipped).toBe(2);
    expect(view.failed).toEqual([]);
    expect(view.settled).toBe(3);
    expect(view.total).toBe(3);
  });

  it("a failure without facts reads as a generic failure: the panel never shows a blank row", () => {
    const view = syncRoundView(
      record({ accounts: { "acc-1": roundAccount("Binance", { status: "failed" }) } }),
      NOW,
    );
    expect(view.failed[0]?.failure).toEqual({ tier: "internal" });
  });

  it("a round written by the previous version (free-text error with the address) reads as a generic failure, its text never passed on", () => {
    const oldText =
      "blockbook refused at /api/v2/address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4 (400)";
    const old = { label: "cold", status: "failed", error: oldText } as SyncRoundAccount;
    const view = syncRoundView(record({ finishedAt: NOW, accounts: { "acc-1": old } }), NOW);
    expect(view.failed).toEqual([
      { accountId: "acc-1", label: "cold", failure: { tier: "internal" } },
    ]);
    expect(JSON.stringify(view)).not.toContain("bc1qw508");
  });

  it('`x / N` counts "with a result / total"; accounts not yet reached do not count', () => {
    const view = syncRoundView(
      record({
        accounts: {
          "acc-1": roundAccount("Binance", { status: "synced" }),
          "acc-2": roundAccount("Kraken", { status: "failed", failure: { tier: "internal" } }),
          "acc-3": roundAccount("Bybit"),
        },
      }),
      NOW,
    );
    expect(view.settled).toBe(2);
    expect(view.total).toBe(3);
  });

  it("the whole-round failure message is carried verbatim", () => {
    const view = syncRoundView(record({ finishedAt: NOW, error: "account store exploded" }), NOW);
    expect(view.error).toBe("account store exploded");
    expect(view.failed).toEqual([]);
  });
});

describe("who is syncing", () => {
  it("first one not yet reached: this is what polling sees", () => {
    const view = syncRoundView(
      record({
        accounts: {
          "acc-1": roundAccount("Binance", { status: "synced" }),
          "acc-2": roundAccount("Kraken"),
          "acc-3": roundAccount("Bybit"),
        },
      }),
      NOW,
    );
    expect(view.current).toBe("Kraken");
  });

  it("all have results: nobody is syncing", () => {
    const view = syncRoundView(
      record({ accounts: { "acc-1": roundAccount("Binance", { status: "synced" }) } }),
      NOW,
    );
    expect(view.current).toBeNull();
  });

  it("finalized round: still-pending accounts leave the denominator and go into unresolved", () => {
    const view = syncRoundView(
      record({
        finishedAt: NOW,
        accounts: {
          "acc-1": roundAccount("Binance", { status: "synced" }),
          "acc-2": roundAccount("Kraken", { status: "synced" }),
          "acc-3": roundAccount("已归档的"),
        },
      }),
      NOW,
    );
    expect(view.total).toBe(2);
    expect(view.settled).toBe(2);
    expect(view.synced).toBe(2);
    expect(view.unresolved).toBe(1);
  });
});
