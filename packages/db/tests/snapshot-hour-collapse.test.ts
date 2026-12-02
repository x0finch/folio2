import type { Note } from "@folio/connectors-basic";
import { isNotNull, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { snapshots } from "../src/schema";
import { db, forDomain, resetUser, rows } from "./harness";

// Snapshots from sync collapse per clock hour: for one account, only the last in an hour is kept.
//
// Needs a real database: the delete-then-insert atomicity and ON DELETE CASCADE removing balance rows can't be proven on a fake db.
const snapshotsOf = forDomain((db) => db.snapshots);
const accountsOf = forDomain((db) => db.accounts);

const USER = "user-collapse";
const OTHER = "user-collapse-other";
const HOUR = 3_600_000;
// A top-of-hour instant (1_800_000_000_000 isn't one, so take the start of its hour) to make same/different hour explicit.
const H0 = Math.floor(1_800_000_000_000 / HOUR) * HOUR;

// Tests in a file share one database: delete the user row (cascades accounts/snapshots/...) and re-insert. Both groups use these two users, so the whole-table counts see only the current case.
beforeEach(async () => {
  await resetUser(USER);
  await resetUser(OTHER);
});

const account = (label: string, userId = USER) =>
  accountsOf(userId)
    .create({ connectorId: "bitcoin", label, creds: null })
    .then((a) => a.id);

/** Writes one snapshot; `holdings` sets the balance row count (to see whether the cascade removed them). */
const write = (
  accountId: string,
  takenAt: number,
  totalUsd: number,
  { collapse = true, holdings = 1, userId = USER } = {},
) =>
  snapshotsOf(userId).write(
    accountId,
    {
      takenAt,
      totalUsd,
      balances: Array.from({ length: holdings }, (_, i) => ({
        amount: 1,
        usdValue: totalUsd / holdings,
        kind: "spot" as const,
        tokenId: `tok-${i}`, // any non-empty value (NOT NULL, no FK); identity is irrelevant here
      })),
    },
    { collapseSameHour: collapse },
  );

const count = async (table: string, where = "true"): Promise<number> =>
  (await rows<{ n: number }>(sql.raw(`select count(*)::int as n from ${table} where ${where}`)))[0]
    ?.n ?? 0;

const snapshotRows = () => count("snapshots");
const balanceRows = () => count("snapshot_balances");

describe("hour collapse", () => {
  it("writing again within the same hour leaves only the later one", async () => {
    const acc = await account("a");
    await write(acc, H0 + 5 * 60_000, 100);
    await write(acc, H0 + 35 * 60_000, 200);

    expect(await snapshotRows()).toBe(1);
    const [row] = await snapshotsOf(USER).listByAccount(acc);
    expect(row.totalUsd).toBe(200);
    expect(row.takenAt).toBe(H0 + 35 * 60_000);
  });

  it("the collapsed snapshot's balance rows go with it (via ON DELETE CASCADE, not a manual delete)", async () => {
    // Collapse deletes only `snapshots`; balance rows that stayed would be unreadable orphans piling up hourly.
    const acc = await account("cascade");
    await write(acc, H0 + 1000, 100, { holdings: 3 });
    expect(await balanceRows()).toBe(3);

    await write(acc, H0 + 2000, 100, { holdings: 2 });
    expect(await snapshotRows()).toBe(1);
    expect(await balanceRows()).toBe(2); // the old 3 are gone, only the new 2 remain
  });

  it("different hours don't collapse: one millisecond apart is two hours", async () => {
    // Cut by absolute hour (as the read side does), not "within an hour of the previous": 59:59.999 and the next 00:00.000 are 1ms apart but separate buckets.
    const acc = await account("edge");
    await write(acc, H0 + HOUR - 1, 100);
    await write(acc, H0 + HOUR, 200);

    expect(await snapshotRows()).toBe(2);
  });

  it("does not collapse by default: without the flag it appends as before", async () => {
    // Import (`importSnapshot`) calls this method and restores historical facts, so the default must not collapse.
    const acc = await account("append");
    await write(acc, H0 + 1000, 100, { collapse: false });
    await write(acc, H0 + 2000, 200, { collapse: false });

    expect(await snapshotRows()).toBe(2);
  });

  it("collapses only the same account: another account's same-hour snapshot is untouched", async () => {
    const a = await account("a");
    const b = await account("b");
    await write(a, H0 + 1000, 100);
    await write(b, H0 + 1000, 50);
    await write(a, H0 + 2000, 300);

    expect(await snapshotRows()).toBe(2); // one of a, one of b
    const [rowB] = await snapshotsOf(USER).listByAccount(b);
    expect(rowB.totalUsd).toBe(50);
  });

  it("does not cross users: another user's same-hour snapshots are untouched", async () => {
    const theirs = await account("theirs", OTHER);
    await write(theirs, H0 + 1000, 70, { userId: OTHER });

    const mine = await account("mine");
    await write(mine, H0 + 1000, 100);
    await write(mine, H0 + 2000, 200);

    expect(await snapshotRows()).toBe(2); // mine and theirs
    const [rowTheirs] = await snapshotsOf(OTHER).listByAccount(theirs);
    expect(rowTheirs.totalUsd).toBe(70);
  });

  it("returns the new snapshot's id; the old id is gone", async () => {
    const acc = await account("ids");
    const first = await write(acc, H0 + 1000, 100);
    const second = await write(acc, H0 + 2000, 200);

    expect(second).not.toBe(first);
    const [row] = await snapshotsOf(USER).listByAccount(acc);
    expect(row.id).toBe(second);
  });

  it("the overview reads the collapsed snapshot", async () => {
    const acc = await account("latest");
    await write(acc, H0 + 1000, 100, { holdings: 2 });
    await write(acc, H0 + 2000, 250, { holdings: 1 });

    const [latest] = await snapshotsOf(USER).latest();
    expect(latest.snapshot.totalUsd).toBe(250);
    expect(latest.balances).toHaveLength(1);
  });
});

describe("prune notes", () => {
  // Retention of display notes: cron prunes notes outside the window daily, only notes (never meta), and never each account's latest snapshot.
  //
  // Needs a real database: after pruning the read path returns null, indistinguishable from "never had a note"; only counting rows tells a real prune from a no-op.
  //
  // Orchestration (per user, window computation) is in `apps/web/tests/server/prune-notes-all-users.test.ts`.
  const DAY = 86_400_000;
  const NOW = 1_800_000_000_000;
  const WINDOW = 7 * DAY;

  const note = (title: string): Note[] => [{ title, content: [{ label: "n", value: 1 }] }];
  const balanceNote = (title: string): Note => ({ title, content: [{ label: "n", value: 1 }] });

  /** Writes a snapshot with a note (optionally one balance, which has its own note + meta). */
  const snap = (accountId: string, takenAt: number, withBalance = false, userId = USER) =>
    snapshotsOf(userId).write(accountId, {
      takenAt,
      totalUsd: 1,
      note: note(`n@${takenAt}`),
      balances: withBalance
        ? [
            {
              amount: 1,
              usdValue: 1,
              kind: "defi",
              tokenId: "tok-x", // any non-empty value (NOT NULL, no FK); identity is irrelevant here
              note: balanceNote(`b@${takenAt}`),
              meta: { protocol: "aave" },
            },
          ]
        : [],
    });

  const notedSnapshots = () => count("snapshots", "note is not null");
  const notedBalances = () => count("snapshot_balances", "note is not null");
  const metaRows = () => count("snapshot_balances", "meta_json is not null");

  const prune = (olderThan = NOW - WINDOW, userId = USER) =>
    snapshotsOf(userId).pruneNotes(olderThan);

  describe("prune notes by retention", () => {
    it("prunes outside the window and keeps inside", async () => {
      const acc = await account("a");
      await snap(acc, NOW - 30 * DAY); // outside the window
      await snap(acc, NOW - 10 * DAY); // outside the window
      await snap(acc, NOW - 1 * DAY); // inside the window
      await snap(acc, NOW); // inside the window + latest

      const r = await prune();
      expect(r.snapshots).toBe(2);
      expect(await notedSnapshots()).toBe(2);
    });

    it("**each account's latest is never pruned**, even entirely outside the window", async () => {
      // A stopped account (archived / bad credentials) sits wholly outside the window; a time cutoff would prune its only note, yet the UI reads exactly that snapshot.
      const acc = await account("stale");
      await snap(acc, NOW - 100 * DAY);
      await snap(acc, NOW - 90 * DAY); // this is the latest, though also old

      const r = await prune();
      expect(r.snapshots).toBe(1); // only the earlier one was pruned
      expect(await notedSnapshots()).toBe(1);
      // What remains must be the latest
      const kept = await db
        .select({ t: snapshots.takenAt })
        .from(snapshots)
        .where(isNotNull(snapshots.note));
      expect(kept).toEqual([{ t: NOW - 90 * DAY }]);
    });

    it("each account judges its own latest, not one global pick", async () => {
      const a = await account("a");
      const b = await account("b");
      await snap(a, NOW - 50 * DAY);
      await snap(a, NOW - 40 * DAY); // a's latest
      await snap(b, NOW - 30 * DAY);
      await snap(b, NOW - 20 * DAY); // b's latest

      await prune();
      expect(await notedSnapshots()).toBe(2); // one kept per account
    });

    it("an account with one snapshot loses none", async () => {
      const acc = await account("solo");
      await snap(acc, NOW - 99 * DAY);

      const r = await prune();
      expect(r.snapshots).toBe(0);
      expect(await notedSnapshots()).toBe(1);
    });

    it("balance-level notes are pruned too", async () => {
      const acc = await account("bal");
      await snap(acc, NOW - 30 * DAY, true);
      await snap(acc, NOW, true);

      const r = await prune();
      expect(r.balances).toBe(1);
      expect(await notedBalances()).toBe(1);
    });

    it("**`meta_json` is never touched**: shared logic reads it and pruning would corrupt history", async () => {
      // 24h P&L reads DeFi protocol names from meta and balance-kind reads role from old perp rows; notes may be pruned because no shared logic reads them, meta may not.
      const acc = await account("meta");
      await snap(acc, NOW - 30 * DAY, true);
      await snap(acc, NOW, true);
      expect(await metaRows()).toBe(2);

      await prune();
      expect(await metaRows()).toBe(2); // pruning notes leaves meta alone
    });

    it("idempotent: pruning again changes nothing", async () => {
      const acc = await account("idem");
      await snap(acc, NOW - 30 * DAY, true);
      await snap(acc, NOW, true);

      const first = await prune();
      const second = await prune();
      expect(first.snapshots).toBe(1);
      expect(second.snapshots).toBe(0);
      expect(second.balances).toBe(0);
    });

    it("doesn't cross users: another user's notes are untouched", async () => {
      // Another user: both snapshots are old enough that one would be pruned on time alone, but this run prunes USER.
      const theirs = await account("theirs", OTHER);
      await snap(theirs, NOW - 60 * DAY, false, OTHER);
      await snap(theirs, NOW - 50 * DAY, false, OTHER);

      const mine = await account("mine");
      await snap(mine, NOW - 30 * DAY);
      await snap(mine, NOW);

      const r = await prune();
      expect(r.snapshots).toBe(1); // only mine was pruned
      // The whole db still has 3 noted snapshots: my latest 1 plus the other's 2
      expect(await notedSnapshots()).toBe(3);
    });
  });

  describe("read path after pruning", () => {
    it("the UI path (latest) is unaffected: it reads the latest snapshot", async () => {
      const acc = await account("read");
      await snap(acc, NOW - 30 * DAY);
      await snap(acc, NOW);

      await prune();
      const [row] = await snapshotsOf(USER).latest();
      expect(row.note?.[0]?.title).toBe(`n@${NOW}`);
    });

    it("the export path (listPage) gets old snapshots with empty notes, but the rows remain", async () => {
      const acc = await account("export");
      await snap(acc, NOW - 30 * DAY);
      await snap(acc, NOW);

      await prune();
      const page = await snapshotsOf(USER).listPage(acc, 10);
      expect(page).toHaveLength(2); // neither snapshot was deleted
      expect(page.filter((s) => s.note != null)).toHaveLength(1);
    });
  });
});
