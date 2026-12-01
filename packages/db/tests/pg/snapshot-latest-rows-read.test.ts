import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { user } from "../../src/pg/schema/auth";
import {
  canReadPlans,
  db,
  forDomain,
  planOf,
  rows,
  rowsRead,
  type Statement,
  statementsOf,
} from "./harness";
import { seedSnapshots } from "./seed";

// Cost regression for `latest()` / `asOf()`: these reads run on every page load and cron round, and a GROUP BY + max() formulation reads every snapshot. The property is that snapshot rows read depend on account count, not snapshot count, so the assertion compares two scales and pins the absolute number at one row per account.
//
// The statements are recorded from the ops and their executed plans read back: it measures the production statement, not an equivalent copy.

const USER = "user-rows-read";
const ACCOUNTS = 10;
const HOUR_MS = 3_600_000;

const accountsOf = forDomain((db) => db.accounts);
const snapshotsOf = forDomain((db) => db.snapshots);

let accountIds: string[] = [];

// Tops each account up to `perAccount` hourly snapshots ([from, perAccount)); the planner then gets fresh statistics, as autovacuum gives it in production.
async function seedHourly(from: number, perAccount: number): Promise<void> {
  await seedSnapshots({
    accountIds,
    from,
    to: perAccount,
    start: 0,
    stepMs: HOUR_MS,
    totalUsd: "n.i",
  });
  await rows(sql`analyze`);
}

const snapshotCount = async (): Promise<number> =>
  (
    await rows<{ n: number }>(
      sql`select count(*)::int as n from snapshots s join accounts a on a.id = s.account_id where a.user_id = ${USER}`,
    )
  )[0].n;

// The first statement an op emits is the snapshot one; the second fetches the balances.
const firstStatement = (statements: Statement[]): Statement => {
  const first = statements[0];
  if (!first) throw new Error("no statement recorded");
  return first;
};

beforeEach(async () => {
  await db.delete(user).where(eq(user.id, USER)); // cascades accounts / snapshots
  await db.insert(user).values({
    id: USER,
    name: USER,
    email: `${USER}@example.com`,
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  accountIds = [];
  for (let i = 0; i < ACCOUNTS; i++) {
    const created = await accountsOf(USER).create({
      connectorId: "manual",
      label: `A${i}`,
      creds: "x",
    });
    accountIds.push(created.id);
  }
});

describe.skipIf(!canReadPlans)("snapshot rows read do not grow with total snapshots", () => {
  it("latest(): 2000 and 6000 snapshots read one snapshot row per account, off the index", async () => {
    await seedHourly(0, 200);
    expect(await snapshotCount()).toBe(2000);
    const small = await planOf(
      firstStatement((await statementsOf(() => snapshotsOf(USER).latest())).statements),
    );

    await seedHourly(200, 600);
    expect(await snapshotCount()).toBe(6000);
    const { result, statements } = await statementsOf(() => snapshotsOf(USER).latest());
    const large = await planOf(firstStatement(statements));

    expect(rowsRead(large, "snapshots")).toBe(rowsRead(small, "snapshots"));
    expect(rowsRead(large, "snapshots")).toBe(ACCOUNTS);

    // Plan: the snapshot side walks (account_id, taken_at, seq) backwards and stops at the first row; nothing sorts, nothing scans the table.
    const onSnapshots = large.filter((n) => n["Relation Name"] === "snapshots");
    expect(onSnapshots.map((n) => [n["Node Type"], n["Index Name"]])).toEqual([
      ["Index Scan", "snapshots_account_id_taken_at_idx"],
    ]);
    expect(large.map((n) => n["Node Type"])).not.toContain("Sort");

    // Behaviour unchanged: one per account, the latest one (index 599).
    expect(result).toHaveLength(ACCOUNTS);
    expect(result.every((r) => r.snapshot.takenAt === 599 * HOUR_MS)).toBe(true);
  });

  // Production shape: t = latest - 24h, floor = t - 7d. A scan of the window would read 168 rows per account; this is one point lookup each.
  it("asOf(): production-shaped [t-7d, t] window, reads independent of total", async () => {
    const measureAt = async (top: number) => {
      const t = (top - 24) * HOUR_MS;
      const { result, statements } = await statementsOf(() =>
        snapshotsOf(USER).asOf(t, t - 7 * 24 * HOUR_MS),
      );
      return { result, plan: await planOf(firstStatement(statements)), t };
    };

    await seedHourly(0, 200);
    const small = await measureAt(199);
    await seedHourly(200, 600);
    const large = await measureAt(599);

    expect(rowsRead(large.plan, "snapshots")).toBe(rowsRead(small.plan, "snapshots"));
    expect(rowsRead(large.plan, "snapshots")).toBe(ACCOUNTS);
    expect(
      large.plan.filter((n) => n["Relation Name"] === "snapshots").map((n) => n["Index Name"]),
    ).toEqual(["snapshots_account_id_taken_at_idx"]);
    expect(large.result.every((r) => r.snapshot.takenAt === large.t)).toBe(true);
  });

  it("the raw variants send the same snapshot lookup", async () => {
    await seedHourly(0, 200);
    const { result, statements } = await statementsOf(() => snapshotsOf(USER).latestRaw());
    expect(result.snapshots).toHaveLength(ACCOUNTS);
    for (const statement of statements) {
      const plan = await planOf(statement);
      // The balance statement may not reach the snapshots at all when no balance row exists.
      expect(rowsRead(plan, "snapshots")).toBeLessThanOrEqual(ACCOUNTS);
      expect(plan.map((n) => n["Node Type"])).not.toContain("Seq Scan");
    }
    expect(rowsRead(await planOf(firstStatement(statements)), "snapshots")).toBe(ACCOUNTS);
  });
});
