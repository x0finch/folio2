import { asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { HISTORY_SAMPLED_BUCKETS } from "../src/domains/history-minmax";
import { accountDailyTotals, accounts, snapshots } from "../src/schema";
import {
  canReadPlans,
  db,
  forDomain,
  planOf,
  resetUser,
  rows,
  rowsRead,
  type Statement,
  statementsOf,
} from "./harness";
import { rebuildDailyTotals, seedSnapshots } from "./seed";

// Daily rollup: maintained in the same transaction as snapshots and read by long windows instead of scanning snapshots. Needs a real database: statement ordering inside the transaction (the recompute sees the rows just written), upsert `excluded`, and the tie-break on write order.

const snapshotsOf = forDomain((db) => db.snapshots);
const accountsOf = forDomain((db) => db.accounts);

const USER = "user-daily-totals";
const HOUR = 3_600_000;
const DAY = 86_400_000;
// A UTC midnight (the start of the day containing 1_800_000_000_000).
const D0 = Math.floor(1_800_000_000_000 / DAY) * DAY;

interface DailyRow {
  account_id: string;
  day: number;
  open_usd: number;
  open_at: number;
  min_usd: number;
  min_at: number;
  max_usd: number;
  max_at: number;
  close_usd: number;
  close_at: number;
}

beforeEach(async () => {
  await resetUser(USER);
});

const account = (label: string) =>
  accountsOf(USER)
    .create({ connectorId: "bitcoin", label, creds: null })
    .then((a) => a.id);

const write = (accountId: string, takenAt: number, totalUsd: number, collapse = false) =>
  snapshotsOf(USER).write(
    accountId,
    {
      takenAt,
      totalUsd,
      balances: [{ amount: 1, usdValue: totalUsd, kind: "spot", tokenId: "t" }],
    },
    { collapseSameHour: collapse },
  );

/** All of this user's rollup rows, sorted by (account, day). */
const dailyRows = (): Promise<DailyRow[]> =>
  db
    .select({
      account_id: accountDailyTotals.accountId,
      day: accountDailyTotals.day,
      open_usd: accountDailyTotals.openUsd,
      open_at: accountDailyTotals.openAt,
      min_usd: accountDailyTotals.minUsd,
      min_at: accountDailyTotals.minAt,
      max_usd: accountDailyTotals.maxUsd,
      max_at: accountDailyTotals.maxAt,
      close_usd: accountDailyTotals.closeUsd,
      close_at: accountDailyTotals.closeAt,
    })
    .from(accountDailyTotals)
    .innerJoin(accounts, eq(accounts.id, accountDailyTotals.accountId))
    .where(eq(accounts.userId, USER))
    .orderBy(asc(sql`${accountDailyTotals.accountId} collate "C"`), asc(accountDailyTotals.day));

/** Reference: computed directly from snapshots by definition (a third implementation, independent of the write side and the SQL rebuild). */
async function expectedFromSnapshots(): Promise<DailyRow[]> {
  const results = await db
    .select({
      account_id: snapshots.accountId,
      taken_at: snapshots.takenAt,
      total_usd: snapshots.totalUsd,
      rid: snapshots.seq,
    })
    .from(snapshots)
    .innerJoin(accounts, eq(accounts.id, snapshots.accountId))
    .where(eq(accounts.userId, USER));
  const groups = new Map<string, typeof results>();
  for (const r of results) {
    const key = `${r.account_id}|${Math.floor(r.taken_at / DAY) * DAY}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: DailyRow[] = [];
  for (const [key, rows] of groups) {
    const [accountId, day] = key.split("|");
    const byTime = [...rows].sort((a, b) => a.taken_at - b.taken_at || a.rid - b.rid);
    const low = [...rows].sort(
      (a, b) => a.total_usd - b.total_usd || a.taken_at - b.taken_at || a.rid - b.rid,
    )[0];
    const high = [...rows].sort(
      (a, b) => b.total_usd - a.total_usd || a.taken_at - b.taken_at || a.rid - b.rid,
    )[0];
    const first = byTime[0];
    const last = byTime[byTime.length - 1];
    out.push({
      account_id: accountId,
      day: Number(day),
      open_usd: first.total_usd,
      open_at: first.taken_at,
      min_usd: low.total_usd,
      min_at: low.taken_at,
      max_usd: high.total_usd,
      max_at: high.taken_at,
      close_usd: last.total_usd,
      close_at: last.taken_at,
    });
  }
  return out.sort(
    (a, b) =>
      (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0) || a.day - b.day,
  );
}

describe("maintained on snapshot write", () => {
  it("appends arriving out of order: open/min/max/close land in place", async () => {
    const acc = await account("a");
    await write(acc, D0 + 10 * HOUR, 150);
    await write(acc, D0 + 2 * HOUR, 120); // earlier: becomes open
    await write(acc, D0 + 20 * HOUR, 130); // latest: close
    await write(acc, D0 + 5 * HOUR, 90); // lowest
    await write(acc, D0 + 15 * HOUR, 200); // highest
    await write(acc, D0 + DAY + HOUR, 1); // next day, its own row

    expect(await dailyRows()).toEqual([
      {
        account_id: acc,
        day: D0,
        open_usd: 120,
        open_at: D0 + 2 * HOUR,
        min_usd: 90,
        min_at: D0 + 5 * HOUR,
        max_usd: 200,
        max_at: D0 + 15 * HOUR,
        close_usd: 130,
        close_at: D0 + 20 * HOUR,
      },
      {
        account_id: acc,
        day: D0 + DAY,
        open_usd: 1,
        open_at: D0 + DAY + HOUR,
        min_usd: 1,
        min_at: D0 + DAY + HOUR,
        max_usd: 1,
        max_at: D0 + DAY + HOUR,
        close_usd: 1,
        close_at: D0 + DAY + HOUR,
      },
    ]);
  });

  it("when collapseSameHour replaces that day's high, the whole day is recomputed and the old extreme leaves", async () => {
    const acc = await account("collapse");
    await write(acc, D0 + 3 * HOUR, 100, true);
    await write(acc, D0 + 9 * HOUR + 60_000, 500, true); // the day's high
    await write(acc, D0 + 12 * HOUR, 110, true);
    // Syncing the same hour again: the 500 row is deleted and replaced by 105. An incremental compare would leave 500 as max, so recompute.
    await write(acc, D0 + 9 * HOUR + 30 * 60_000, 105, true);

    const [row] = await dailyRows();
    expect(row.max_usd).toBe(110);
    expect(row.max_at).toBe(D0 + 12 * HOUR);
    expect(row.min_usd).toBe(100);
    expect(row.close_usd).toBe(110);
    expect(await dailyRows()).toEqual(await expectedFromSnapshots());
  });

  it("when collapseSameHour replaces the day's only / last snapshot, close follows", async () => {
    const acc = await account("only");
    await write(acc, D0 + 23 * HOUR + 1000, 300, true);
    await write(acc, D0 + 23 * HOUR + 2000, 250, true);

    expect(await dailyRows()).toEqual([
      {
        account_id: acc,
        day: D0,
        open_usd: 250,
        open_at: D0 + 23 * HOUR + 2000,
        min_usd: 250,
        min_at: D0 + 23 * HOUR + 2000,
        max_usd: 250,
        max_at: D0 + 23 * HOUR + 2000,
        close_usd: 250,
        close_at: D0 + 23 * HOUR + 2000,
      },
    ]);
  });

  it("deleting an account removes its rollup too (FK cascade)", async () => {
    const acc = await account("gone");
    await write(acc, D0 + HOUR, 10);
    expect(await dailyRows()).toHaveLength(1);
    await accountsOf(USER).remove(acc);
    expect(await dailyRows()).toHaveLength(0);
  });
});

describe("the rollup against a from-scratch computation", () => {
  it("appends, collapses, ties and day changes: maintained rows match both independent rebuilds verbatim", async () => {
    const a = await account("a");
    const b = await account("b");
    // A mix: append + collapse, out of order, equal-value ties, across days, same-instant ties.
    for (let h = 0; h < 50; h++) {
      await write(a, D0 + h * HOUR + 60_000, 100 + ((h * 37) % 23), h % 2 === 0);
    }
    await write(a, D0 + 4 * HOUR + 60_000, 100 + ((4 * 37) % 23), true); // same value again in the same hour
    await write(b, D0 + 30 * HOUR, 50);
    await write(b, D0 + 30 * HOUR, 60); // same-instant tie: the later write is close
    await write(b, D0 + 26 * HOUR, 60); // same as the highest, earlier: max_at takes it
    await write(b, D0 + 2 * HOUR, 70);

    const maintained = await dailyRows();
    expect(maintained).toEqual(await expectedFromSnapshots());

    await rebuildDailyTotals();
    expect(await dailyRows()).toEqual(maintained);
  }, 30_000);
});

// Hourly snapshots seeded via SQL (thousands of rows; `write` is too slow), then the rollup is rebuilt from them.
async function seedHourly(accountIds: string[], fromHour: number, toHour: number): Promise<void> {
  await seedSnapshots({
    accountIds,
    from: fromHour,
    to: toHour,
    start: D0,
    stepMs: HOUR,
    totalUsd: "1000 + (n.i * 7919) % 500",
  });
  await rebuildDailyTotals();
  await rows(sql`analyze`);
}

describe.skipIf(!canReadPlans)("long windows read the rollup, not snapshots", () => {
  const ACCOUNTS = 3;
  const WINDOW_DAYS = 30;

  it("30-day window: history 60 to 400 days, snapshot rows read unchanged; no statement scans the snapshot table", async () => {
    const ids: string[] = [];
    for (let i = 0; i < ACCOUNTS; i++) ids.push(await account(`A${i}`));

    const measure = async (historyDays: number) => {
      const now = D0 + historyDays * DAY;
      const since = now - WINDOW_DAYS * DAY;
      const all = {
        portfolio: await statementsOf(() => snapshotsOf(USER).listDailyTotals(ids, since)),
        sampled: await statementsOf(() => snapshotsOf(USER).listSampledTotals(ids, since)),
        single: await statementsOf(() => snapshotsOf(USER).listDailyTotalsByAccount(ids[0], since)),
        singleSampled: await statementsOf(() =>
          snapshotsOf(USER).listSampledTotalsByAccount(ids[0], since),
        ),
      };
      // Measure here: the window has only a lower bound, so after seeding more history the "small" set wouldn't be the same window.
      const plans = {} as Record<keyof typeof all, Awaited<ReturnType<typeof planOf>>>;
      for (const k of Object.keys(all) as (keyof typeof all)[]) {
        plans[k] = (await Promise.all(all[k].statements.map(planOf))).flat();
      }
      return { ...all, plans };
    };

    await seedHourly(ids, 0, 60 * 24);
    const small = await measure(60);
    await seedHourly(ids, 60 * 24, 400 * 24);
    const large = await measure(400);

    for (const k of ["portfolio", "sampled", "single", "singleSampled"] as const) {
      expect(rowsRead(large.plans[k], "snapshots")).toBe(rowsRead(small.plans[k], "snapshots"));
      // The snapshot table may only be point-looked-up through its (account_id, taken_at, seq) index (carry-in), never scanned.
      const onSnapshots = large.plans[k].filter((n) => n["Relation Name"] === "snapshots");
      expect(onSnapshots.map((n) => n["Node Type"])).not.toContain("Seq Scan");
    }
    // Carry-in is one snapshot row per account, however long the history.
    expect(rowsRead(large.plans.portfolio, "snapshots")).toBe(ACCOUNTS);
    // Portfolio daily line: at most 1 row per account per day plus one carry-in row.
    expect(large.portfolio.result.length).toBeLessThanOrEqual(ACCOUNTS * (WINDOW_DAYS + 2));
    // Single-account daily line: at most 4 points per day.
    expect(large.single.result.length).toBeLessThanOrEqual(4 * (WINDOW_DAYS + 1));
  }, 120_000);
});

/** Portfolio step reconstruction (same semantics as apps/web buildPortfolioHistory). */
function timeline(rows: readonly { accountId: string; takenAt: number; totalUsd: number }[]) {
  const sorted = [...rows].sort((a, b) => a.takenAt - b.takenAt);
  const latest = new Map<string, number>();
  const out: { t: number; total: number }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    latest.set(sorted[i].accountId, sorted[i].totalUsd);
    if (i + 1 < sorted.length && sorted[i + 1].takenAt === sorted[i].takenAt) continue;
    let total = 0;
    for (const v of latest.values()) total += v;
    out.push({ t: sorted[i].takenAt, total });
  }
  return out;
}

/** Keeps each UTC day's last point (matches apps/web `toDailySeries` over a 30-day span). */
const lastPerDay = (points: readonly { t: number; total: number }[]) => {
  const m = new Map<number, { t: number; total: number }>();
  for (const p of points) m.set(Math.floor(p.t / DAY), p);
  return [...m.values()];
};

describe("golden: daily rollup vs hourly snapshots", () => {
  it("portfolio 30 days: each day's close matches the hourly rebuild point by point; single account 1 year: extremes and endpoints match", async () => {
    const a = await account("a");
    const b = await account("b");
    const cold = await account("cold");
    // a / b hourly for 40 days with varying values; cold has one snapshot before the window (the carry-in path). b joins 3 days later.
    for (let h = 0; h < 40 * 24; h += 1) {
      await write(a, D0 + h * HOUR + 60_000, 1000 + Math.round(Math.sin(h / 7) * 300), true);
      if (h >= 72) {
        await write(b, D0 + h * HOUR + 60_000, 500 + Math.round(Math.cos(h / 5) * 120), true);
      }
    }
    await write(cold, D0 - 5 * DAY, 777, true);

    const now = D0 + 40 * DAY;
    const since = now - 30 * DAY + 5 * HOUR; // window start falls mid-day
    const ids = [a, b, cold];

    const hourly = await snapshotsOf(USER).listTotals(since); // input of the old path
    const daily = await snapshotsOf(USER).listDailyTotals(ids, since);

    expect(daily.length).toBeLessThanOrEqual(ids.length * 32);
    expect(hourly.length).toBeGreaterThan(daily.length * 10);
    expect(lastPerDay(timeline(daily))).toEqual(lastPerDay(timeline(hourly)));

    // Single account: over 30 days the daily points equal the raw points on each day's last point (what the browser's downsampleSeries takes).
    const rawA = await snapshotsOf(USER).listTotalsByAccount(a, since);
    const dailyA = await snapshotsOf(USER).listDailyTotalsByAccount(a, since);
    const asPoints = (rows: { takenAt: number; totalUsd: number }[]) =>
      rows.map((r) => ({ t: r.takenAt, total: r.totalUsd }));
    expect(lastPerDay(asPoints(dailyA))).toEqual(lastPerDay(asPoints(rawA)));
    // Daily points are all real observations (each found among the raw points).
    const rawSet = new Set(rawA.map((r) => `${r.takenAt}:${r.totalUsd}`));
    expect(dailyA.every((r) => rawSet.has(`${r.takenAt}:${r.totalUsd}`))).toBe(true);

    // Single-account long window (SQL caps per bucket): global max / min and first/last points match the raw ones.
    const sampledA = await snapshotsOf(USER).listSampledTotalsByAccount(a);
    const allA = await snapshotsOf(USER).listTotalsByAccount(a);
    const vals = (rows: { totalUsd: number }[]) => rows.map((r) => r.totalUsd);
    expect(Math.max(...vals(sampledA))).toBe(Math.max(...vals(allA)));
    expect(Math.min(...vals(sampledA))).toBe(Math.min(...vals(allA)));
    expect(sampledA[0]).toEqual(allA[0]);
    expect(sampledA[sampledA.length - 1]).toEqual(allA[allA.length - 1]);
    expect(sampledA.length).toBeLessThanOrEqual(400);
  }, 300_000);
});

describe("history min / max", () => {
  const snapshotsOf = forDomain((db) => db.snapshots);
  const accounts = forDomain((db) => db.accounts);

  const USER = "user-minmax";
  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  function buildPortfolioTimeline(
    rows: { accountId: string; takenAt: number; totalUsd: number }[],
  ): { t: number; total: number }[] {
    const sorted = [...rows].sort((a, b) => a.takenAt - b.takenAt);
    const latestByAccount = new Map<string, number>();
    const points: { t: number; total: number }[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const row = sorted[i];
      latestByAccount.set(row.accountId, row.totalUsd);
      const isLastAtThisTime = i + 1 === sorted.length || sorted[i + 1].takenAt !== row.takenAt;
      if (!isLastAtThisTime) continue;
      let total = 0;
      for (const v of latestByAccount.values()) total += v;
      points.push({ t: row.takenAt, total });
    }
    return points;
  }

  // True portfolio value at t = sum of each account's latest row <= t (from all raw rows; the reference for closure assertions).
  function trueValueAt(
    allRows: { accountId: string; takenAt: number; totalUsd: number }[],
    t: number,
  ): number {
    const latest = new Map<string, number>();
    for (const r of [...allRows].sort((a, b) => a.takenAt - b.takenAt)) {
      if (r.takenAt <= t) latest.set(r.accountId, r.totalUsd);
    }
    let sum = 0;
    for (const v of latest.values()) sum += v;
    return sum;
  }

  async function seedManySnapshots(
    accountId: string,
    count: number,
    startAt: number,
    stepMs: number,
    valueAt: (i: number) => number,
  ) {
    for (let i = 0; i < count; i++) {
      await snapshotsOf(USER).write(accountId, {
        takenAt: startAt + i * stepMs,
        totalUsd: valueAt(i),
        balances: [],
      });
    }
  }

  // One snapshot per day seeded directly (hundreds of rows; `write` is too slow), then the daily rollup is rebuilt from them.
  async function seedDaily(accountId: string, startAt: number, values: number[]) {
    await db.insert(snapshots).values(
      values.map((v, i) => ({
        id: `${accountId}-${i}`,
        accountId,
        takenAt: startAt + i * DAY,
        totalUsd: v,
      })),
    );
    await rebuildDailyTotals();
  }

  beforeEach(async () => {
    await resetUser(USER);
  });

  // Long-window input: the server caps per bucket in SQL and downsampling happens in the browser. These pin the row-count upper bound and that real observations are included.
  describe("history sampled", () => {
    it("listSampledTotalsByAccount: at most 4 points per bucket, row count independent of history length, global extremes and first/last kept", async () => {
      const acc = await accounts(USER).create({ connectorId: "binance", label: "B", creds: "x" });
      const start = 1_000_000;
      await seedManySnapshots(acc.id, 120, start, DAY, (i) => 100 + Math.sin(i / 3) * 50);

      const raw = await snapshotsOf(USER).listTotalsByAccount(acc.id);
      const sampled = await snapshotsOf(USER).listSampledTotalsByAccount(acc.id, undefined, 10);

      expect(raw).toHaveLength(120);
      expect(sampled.length).toBeLessThanOrEqual(10 * 4);
      expect(sampled.length).toBeGreaterThan(10);

      const values = (rows: { totalUsd: number }[]) => rows.map((r) => r.totalUsd);
      expect(Math.min(...values(sampled))).toBe(Math.min(...values(raw)));
      expect(Math.max(...values(sampled))).toBe(Math.max(...values(raw)));
      expect(sampled[0]).toEqual(raw[0]);
      expect(sampled.at(-1)).toEqual(raw.at(-1));
      // Every point is a real observation, ascending.
      const rawSet = new Set(raw.map((r) => `${r.takenAt}:${r.totalUsd}`));
      expect(sampled.every((r) => rawSet.has(`${r.takenAt}:${r.totalUsd}`))).toBe(true);
      const ts = sampled.map((r) => r.takenAt);
      expect([...ts].sort((a, b) => a - b)).toEqual(ts);
    }, 20_000);

    it("doubling the snapshots does not grow the sampled row count", async () => {
      const acc = await accounts(USER).create({ connectorId: "binance", label: "B", creds: "x" });
      const start = 2_000_000;
      await seedManySnapshots(acc.id, 80, start, DAY, (i) => i);
      const first = await snapshotsOf(USER).listSampledTotalsByAccount(acc.id, undefined, 10);
      await seedManySnapshots(acc.id, 80, start + 80 * DAY, DAY, (i) => 80 + i);
      const second = await snapshotsOf(USER).listSampledTotalsByAccount(acc.id, undefined, 10);

      expect(first.length).toBeLessThanOrEqual(10 * 4);
      // Raw rows double (80 to 160) but emitted rows don't grow: compare before and after, not just each under the cap.
      expect(second.length).toBeLessThanOrEqual(first.length);
    }, 30_000);

    it("listSampledTotals: only requested accounts, bounded rows per account, portfolio extremes and last point are real", async () => {
      const a1 = await accounts(USER).create({ connectorId: "binance", label: "A1", creds: "x" });
      const a2 = await accounts(USER).create({ connectorId: "binance", label: "A2", creds: "x" });
      const other = await accounts(USER).create({ connectorId: "binance", label: "X", creds: "x" });
      const start = 3_000_000;
      // a1 hovers around 10; a2 is absent for 50 days then +90, so the portfolio peak is a1's peak 14 + 90 after a2 enters.
      await seedDaily(
        a1.id,
        start,
        Array.from({ length: 100 }, (_, i) => 10 + (i % 5)),
      );
      await seedDaily(
        a2.id,
        start + 50 * DAY,
        Array.from({ length: 50 }, () => 90),
      );
      await seedDaily(
        other.id,
        start,
        Array.from({ length: 100 }, () => 999),
      );

      const raw = (await snapshotsOf(USER).listTotals()).filter((r) => r.accountId !== other.id);
      const rows = await snapshotsOf(USER).listSampledTotals([a1.id, a2.id], undefined, 10);
      expect(rows.every((r) => r.accountId === a1.id || r.accountId === a2.id)).toBe(true);
      for (const id of [a1.id, a2.id]) {
        expect(rows.filter((r) => r.accountId === id).length).toBeLessThanOrEqual(3 * 10 + 1);
      }

      const series = buildPortfolioTimeline(rows);
      const last = series.at(-1);
      expect(last?.total).toBe(trueValueAt(raw, last?.t ?? 0));
      expect(Math.max(...series.map((p) => p.total))).toBe(104);
      expect(Math.min(...series.map((p) => p.total))).toBe(10);
    }, 40_000);

    it("listSampledTotals: after rebuild every point equals the real portfolio value (interleaved timestamps produce no false notches or spikes)", async () => {
      const a1 = await accounts(USER).create({ connectorId: "binance", label: "A1", creds: "x" });
      const a2 = await accounts(USER).create({ connectorId: "binance", label: "A2", creds: "x" });
      const start = 5_000_000;
      // Both accounts change with takenAt interleaved by half a day: a row emitted at its own time would make the other account stale. Emitting only at candidate times with every account's value gives true values.
      await seedDaily(
        a1.id,
        start,
        Array.from({ length: 60 }, (_, i) => 100 + Math.round(Math.sin(i / 2) * 40)),
      );
      await seedDaily(
        a2.id,
        start + DAY / 2,
        Array.from({ length: 60 }, (_, i) => 200 + Math.round(Math.cos(i / 3) * 80)),
      );

      const raw = await snapshotsOf(USER).listTotals();
      const series = buildPortfolioTimeline(
        await snapshotsOf(USER).listSampledTotals([a1.id, a2.id], undefined, 5),
      );
      const truth = buildPortfolioTimeline(raw);

      expect(series.length).toBeGreaterThan(4);
      for (const p of series) expect(p.total).toBe(trueValueAt(raw, p.t));
      expect(Math.min(...series.map((p) => p.total))).toBe(Math.min(...truth.map((p) => p.total)));
      expect(Math.max(...series.map((p) => p.total))).toBe(Math.max(...truth.map((p) => p.total)));
    }, 40_000);

    // A one-day crash in the middle of a multi-day bucket must not be dropped by keeping only each bucket's last close.
    it("a single-day 40% crash mid-bucket survives in the 1-year and all windows", async () => {
      const a1 = await accounts(USER).create({ connectorId: "binance", label: "A1", creds: "x" });
      const a2 = await accounts(USER).create({ connectorId: "binance", label: "A2", creds: "x" });
      const start = 7 * DAY;
      const DAYS = 420;
      const CRASH = 203;
      const wiggle = (i: number) => (i * 37) % 11;
      await seedDaily(
        a1.id,
        start,
        Array.from({ length: DAYS }, (_, i) => (i === CRASH ? 600 : 1000 + wiggle(i))),
      );
      await seedDaily(
        a2.id,
        start + HOUR,
        Array.from({ length: DAYS }, (_, i) => (i === CRASH ? 300 : 500 + wiggle(i + 3))),
      );
      const raw = await snapshotsOf(USER).listTotals();
      const crashTotal = 600 + 300;

      const now = start + DAYS * DAY;
      for (const since of [undefined, now - 365 * DAY]) {
        for (const buckets of [10, undefined]) {
          const rows = await snapshotsOf(USER).listSampledTotals([a1.id, a2.id], since, buckets);
          const cap = 3 * (buckets ?? HISTORY_SAMPLED_BUCKETS) + 1;
          for (const id of [a1.id, a2.id]) {
            expect(rows.filter((r) => r.accountId === id).length).toBeLessThanOrEqual(cap);
          }
          const series = buildPortfolioTimeline(rows);
          expect(Math.min(...series.map((p) => p.total))).toBe(crashTotal);
          for (const p of series) expect(p.total).toBe(trueValueAt(raw, p.t));
        }
      }
    }, 60_000);

    // Manual accounts aren't in the table: the caller passes their step observations (`extra`), which must join the same portfolio timeline, or a synced account's crash would be carried across days.
    it("listSampledTotals + extra (manual): every point is real, the crash survives, manual is capped too", async () => {
      const synced = await accounts(USER).create({
        connectorId: "binance",
        label: "S",
        creds: "x",
      });
      const MANUAL = "manual-acc";
      const start = 9 * DAY;
      const DAYS = 420;
      const CRASH = 203;
      await seedDaily(
        synced.id,
        start,
        Array.from({ length: DAYS }, (_, i) => (i === CRASH ? 400 : 1000 + ((i * 37) % 11))),
      );
      // Manual account: one row at day end, changing value (offset half a day, between the synced candidates).
      const manual = Array.from({ length: DAYS }, (_, i) => ({
        accountId: MANUAL,
        takenAt: start + DAY / 2 + i * DAY,
        totalUsd: 300 + ((i * 13) % 17),
      }));
      const raw = [...(await snapshotsOf(USER).listTotals()), ...manual];
      const truth = buildPortfolioTimeline(raw);

      const now = start + DAYS * DAY;
      for (const since of [undefined, now - 365 * DAY]) {
        for (const buckets of [10, undefined]) {
          const inWindow =
            since == null
              ? manual
              : [
                  { ...manual.filter((r) => r.takenAt < since).at(-1), takenAt: since },
                  ...manual.filter((r) => r.takenAt >= since),
                ].map((r) => ({
                  accountId: MANUAL,
                  takenAt: r.takenAt,
                  totalUsd: r.totalUsd ?? 0,
                }));
          const rows = await snapshotsOf(USER).listSampledTotals(
            [synced.id],
            since,
            buckets,
            inWindow,
          );
          const cap = 3 * (buckets ?? HISTORY_SAMPLED_BUCKETS) + 1;
          for (const id of [synced.id, MANUAL]) {
            const mine = rows.filter((r) => r.accountId === id);
            expect(mine.length).toBeGreaterThan(0);
            expect(mine.length).toBeLessThanOrEqual(cap);
          }
          const series = buildPortfolioTimeline(rows);
          for (const p of series) expect(p.total).toBe(trueValueAt(raw, p.t));
          const crashTotal = Math.min(
            ...truth.filter((p) => since == null || p.t >= since).map((p) => p.total),
          );
          expect(Math.min(...series.map((p) => p.total))).toBe(crashTotal);
        }
      }
    }, 60_000);

    // Invariant (seeded random portfolios, real database): account count, span, offsets, crashes, window and bucket count all vary. Per round: rows per account <= 3 x buckets + 1; every rebuilt point is a real portfolio value; ascending; first/last and global min/max in the window are present. Integer values so summation order can't look like a bug.
    it("random portfolios: every point real, first/last and extremes present, bounded rows", async () => {
      let seed = 2024;
      const rand = () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed / 2 ** 31;
      };
      const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
      let checked = 0;
      let windowed = 0;
      for (let round = 0; round < 10; round++) {
        await resetUser(USER);
        const start = int(1, 1000) * DAY;
        const ids: string[] = [];
        for (let k = int(1, 3); k > 0; k--) {
          const acc = await accounts(USER).create({
            connectorId: "binance",
            label: "A",
            creds: "x",
          });
          ids.push(acc.id);
          let v = int(100, 10_000);
          const values = Array.from({ length: int(5, 90) }, () => {
            const r = rand();
            v = r < 0.3 ? v : Math.max(0, v + int(-500, 500));
            return r > 0.95 ? int(0, 50) : v; // occasional single-day crash
          });
          await seedDaily(acc.id, start + int(0, 40) * DAY + int(0, 23) * HOUR, values);
        }
        const buckets = int(2, 15);
        const raw = await snapshotsOf(USER).listTotals();
        const lastT = Math.max(...raw.map((r) => r.takenAt));
        const since = rand() < 0.5 ? undefined : start + int(0, 60) * DAY + int(0, 23) * HOUR;
        if (since != null && since > lastT) continue;

        checked++;
        if (since != null) windowed++;
        const rows = await snapshotsOf(USER).listSampledTotals(ids, since, buckets);
        for (const id of ids) {
          expect(rows.filter((r) => r.accountId === id).length).toBeLessThanOrEqual(
            3 * buckets + 1,
          );
        }
        const series = buildPortfolioTimeline(rows);
        // Real portfolio timeline in the window: each event time in it, plus the window start when some account has an earlier observation.
        const truth = buildPortfolioTimeline(raw).filter((p) => since == null || p.t >= since);
        if (since != null && raw.some((r) => r.takenAt < since) && truth[0]?.t !== since) {
          truth.unshift({ t: since, total: trueValueAt(raw, since) });
        }

        for (const p of series) expect(p.total).toBe(trueValueAt(raw, p.t));
        for (let i = 1; i < series.length; i++)
          expect(series[i].t).toBeGreaterThan(series[i - 1].t);
        expect(series[0].t).toBe(truth[0].t);
        expect(series.at(-1)?.t).toBe(truth.at(-1)?.t);
        const totals = (xs: { total: number }[]) => xs.map((p) => p.total);
        expect(Math.min(...totals(series))).toBe(Math.min(...totals(truth)));
        expect(Math.max(...totals(series))).toBe(Math.max(...totals(truth)));
      }
      // Make sure `continue` can't silently skip every round: both the full and trimmed windows ran.
      expect(checked).toBeGreaterThanOrEqual(8);
      expect(windowed).toBeGreaterThanOrEqual(3);
    }, 60_000);

    it("listSampledTotals: extra only (pure manual portfolio) still picks candidates and returns them", async () => {
      const rows = await snapshotsOf(USER).listSampledTotals([], undefined, 5, [
        { accountId: "m1", takenAt: 1_000, totalUsd: 10 },
        { accountId: "m1", takenAt: 2_000, totalUsd: 10 },
        { accountId: "m1", takenAt: 3_000, totalUsd: 30 },
        { accountId: "m2", takenAt: 1_500, totalUsd: 5 },
      ]);
      // Adjacent rows with equal values are dropped; every other point is real.
      expect(buildPortfolioTimeline(rows)).toEqual([
        { t: 1_000, total: 10 },
        { t: 1_500, total: 15 },
        { t: 3_000, total: 35 },
      ]);
    });

    it("listTotals: trimming the window adds a carry-in (stale accounts don't vanish from the curve)", async () => {
      const a = await accounts(USER).create({ connectorId: "binance", label: "A", creds: "x" });
      const cold = await accounts(USER).create({ connectorId: "binance", label: "C", creds: "x" });
      await snapshotsOf(USER).write(a.id, { takenAt: 100, totalUsd: 500, balances: [] });
      await snapshotsOf(USER).write(a.id, { takenAt: 1000, totalUsd: 500, balances: [] });
      // cold's latest row is before the window start: without carry-in it would vanish.
      await snapshotsOf(USER).write(cold.id, { takenAt: 50, totalUsd: 200, balances: [] });

      const rows = await snapshotsOf(USER).listTotals(500);
      // cold's start value is carried in, stamped at since=500.
      expect(rows).toContainEqual({ accountId: cold.id, takenAt: 500, totalUsd: 200 });
      // a: the pre-window 100 becomes 500; the in-window 1000 stays.
      expect(
        rows
          .filter((r) => r.accountId === a.id)
          .map((r) => r.takenAt)
          .sort((x, y) => x - y),
      ).toEqual([500, 1000]);
    });

    it("listSampledTotals: trimming the window adds a carry-in (stale accounts don't vanish from the curve)", async () => {
      const a = await accounts(USER).create({ connectorId: "binance", label: "A", creds: "x" });
      const cold = await accounts(USER).create({ connectorId: "binance", label: "C", creds: "x" });
      await snapshotsOf(USER).write(a.id, { takenAt: 100, totalUsd: 500, balances: [] });
      await snapshotsOf(USER).write(a.id, { takenAt: 1000, totalUsd: 500, balances: [] });
      await snapshotsOf(USER).write(cold.id, { takenAt: 50, totalUsd: 200, balances: [] });

      const rows = await snapshotsOf(USER).listSampledTotals([a.id, cold.id], 500);
      expect(rows.some((r) => r.accountId === cold.id)).toBe(true);
      // The portfolio value includes cold's 200 throughout (no longer low).
      const series = buildPortfolioTimeline(rows);
      expect(series.every((p) => p.total === 700)).toBe(true);
    });
  });
});

describe("latest snapshot rows read", () => {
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
    await resetUser(USER);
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
});
