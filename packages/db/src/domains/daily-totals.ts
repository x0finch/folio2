import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Drizzle } from "../connect";
import { accountDailyTotals, accounts, snapshots } from "../schema";

// Daily rollup of snapshot totals. Long-window charts read this instead of raw snapshots, so their
// cost follows the number of days, not the number of syncs.

const DAY_MS = 86_400_000;

export const utcDay = (t: number): number => Math.floor(t / DAY_MS) * DAY_MS;

const TARGET = [accountDailyTotals.accountId, accountDailyTotals.day];

// In DO UPDATE, `old.` is the stored row and `excluded.` the proposed one; a bare column name is
// ambiguous between the two in Postgres.
const old = accountDailyTotals;
const MIN_WINS = sql`excluded.min_usd < ${old.minUsd} OR (excluded.min_usd = ${old.minUsd} AND excluded.min_at < ${old.minAt})`;
const MAX_WINS = sql`excluded.max_usd > ${old.maxUsd} OR (excluded.max_usd = ${old.maxUsd} AND excluded.max_at < ${old.maxAt})`;

/**
 * Incremental merge for writes that never delete snapshots, so extremes can only grow.
 * Ties: open = earliest, close = latest, min/max = earliest at that value (matches
 * `recomputeDailyTotal`).
 */
export const upsertDailyTotal = (
  db: Drizzle,
  accountId: string,
  takenAt: number,
  totalUsd: number,
) =>
  db
    .insert(accountDailyTotals)
    .values({
      accountId,
      day: utcDay(takenAt),
      openUsd: totalUsd,
      openAt: takenAt,
      minUsd: totalUsd,
      minAt: takenAt,
      maxUsd: totalUsd,
      maxAt: takenAt,
      closeUsd: totalUsd,
      closeAt: takenAt,
    })
    .onConflictDoUpdate({
      target: TARGET,
      set: {
        openUsd: sql`CASE WHEN excluded.open_at < ${old.openAt} THEN excluded.open_usd ELSE ${old.openUsd} END`,
        openAt: sql`LEAST(${old.openAt}, excluded.open_at)`,
        minUsd: sql`CASE WHEN ${MIN_WINS} THEN excluded.min_usd ELSE ${old.minUsd} END`,
        minAt: sql`CASE WHEN ${MIN_WINS} THEN excluded.min_at ELSE ${old.minAt} END`,
        maxUsd: sql`CASE WHEN ${MAX_WINS} THEN excluded.max_usd ELSE ${old.maxUsd} END`,
        maxAt: sql`CASE WHEN ${MAX_WINS} THEN excluded.max_at ELSE ${old.maxAt} END`,
        closeUsd: sql`CASE WHEN excluded.close_at >= ${old.closeAt} THEN excluded.close_usd ELSE ${old.closeUsd} END`,
        closeAt: sql`GREATEST(${old.closeAt}, excluded.close_at)`,
      },
    });

/**
 * Full-day recompute for writes that delete snapshots (`collapseSameHour`), where a removed row may
 * have been the day's extreme. Must run in the same transaction after the snapshot insert, so the
 * subqueries see the final rows. The day always has a row, so a NULL here hits NOT NULL and rolls
 * the transaction back rather than storing a bad rollup.
 */
export const recomputeDailyTotal = (db: Drizzle, accountId: string, day: number) => {
  const pick = (col: "total_usd" | "taken_at", order: string) => sql`(
    SELECT ${sql.raw(col)} FROM ${snapshots}
    WHERE account_id = ${accountId} AND taken_at >= ${day} AND taken_at < ${day + DAY_MS}
    ORDER BY ${sql.raw(order)} LIMIT 1
  )`;
  const FIRST = "taken_at ASC, seq ASC";
  const LAST = "taken_at DESC, seq DESC";
  const LOWEST = "total_usd ASC, taken_at ASC, seq ASC";
  const HIGHEST = "total_usd DESC, taken_at ASC, seq ASC";
  return db
    .insert(accountDailyTotals)
    .values({
      accountId,
      day,
      openUsd: pick("total_usd", FIRST),
      openAt: pick("taken_at", FIRST),
      minUsd: pick("total_usd", LOWEST),
      minAt: pick("taken_at", LOWEST),
      maxUsd: pick("total_usd", HIGHEST),
      maxAt: pick("taken_at", HIGHEST),
      closeUsd: pick("total_usd", LAST),
      closeAt: pick("taken_at", LAST),
    })
    .onConflictDoUpdate({
      target: TARGET,
      set: {
        openUsd: sql`excluded.open_usd`,
        openAt: sql`excluded.open_at`,
        minUsd: sql`excluded.min_usd`,
        minAt: sql`excluded.min_at`,
        maxUsd: sql`excluded.max_usd`,
        maxAt: sql`excluded.max_at`,
        closeUsd: sql`excluded.close_usd`,
        closeAt: sql`excluded.close_at`,
      },
    });
};

// `day` lets the planner range-scan the PK; `close_at` carries the semantics (a partial first day counts
// only if its close is inside the window).
const windowConds = (since?: number) =>
  since == null
    ? []
    : [gte(accountDailyTotals.day, utcDay(since)), gte(accountDailyTotals.closeAt, since)];

/**
 * Portfolio curves use each day's first and last snapshot per account: intraday extremes of
 * different accounts happen at different times, and combining them would invent values that never
 * coexisted, while a day's open and close are ordinary observations. The open is what lets the first
 * day of syncs draw a line.
 */
export async function queryDailyOpensAndCloses(
  db: Drizzle,
  userId: string,
  accountIds: readonly string[],
  since?: number,
): Promise<{ accountId: string; takenAt: number; totalUsd: number }[]> {
  if (accountIds.length === 0) return [];
  const rows = await db
    .select({
      accountId: accountDailyTotals.accountId,
      openAt: accountDailyTotals.openAt,
      openUsd: accountDailyTotals.openUsd,
      closeAt: accountDailyTotals.closeAt,
      closeUsd: accountDailyTotals.closeUsd,
    })
    .from(accountDailyTotals)
    .innerJoin(accounts, eq(accounts.id, accountDailyTotals.accountId))
    .where(
      and(
        eq(accounts.userId, userId),
        inArray(accountDailyTotals.accountId, [...accountIds]),
        ...windowConds(since),
      ),
    )
    .orderBy(asc(accountDailyTotals.closeAt));
  const out: { accountId: string; takenAt: number; totalUsd: number }[] = [];
  for (const r of rows) {
    // A partial first day's open falls before the window; the close is inside it via WHERE.
    if (r.openAt < r.closeAt && (since == null || r.openAt >= since)) {
      out.push({ accountId: r.accountId, takenAt: r.openAt, totalUsd: r.openUsd });
    }
    out.push({ accountId: r.accountId, takenAt: r.closeAt, totalUsd: r.closeUsd });
  }
  return out.sort((a, b) => a.takenAt - b.takenAt);
}

/** Single-account curves can draw intraday extremes as-is. Caller has checked ownership. */
export async function queryDailyPointsByAccount(
  db: Drizzle,
  accountId: string,
  since?: number,
): Promise<{ takenAt: number; totalUsd: number }[]> {
  const rows = await db
    .select({
      openUsd: accountDailyTotals.openUsd,
      openAt: accountDailyTotals.openAt,
      minUsd: accountDailyTotals.minUsd,
      minAt: accountDailyTotals.minAt,
      maxUsd: accountDailyTotals.maxUsd,
      maxAt: accountDailyTotals.maxAt,
      closeUsd: accountDailyTotals.closeUsd,
      closeAt: accountDailyTotals.closeAt,
    })
    .from(accountDailyTotals)
    .where(and(eq(accountDailyTotals.accountId, accountId), ...windowConds(since)))
    .orderBy(asc(accountDailyTotals.day));
  return expandDayPoints(rows, since);
}

interface DayPoints {
  openUsd: number;
  openAt: number;
  minUsd: number;
  minAt: number;
  maxUsd: number;
  maxAt: number;
  closeUsd: number;
  closeAt: number;
}

/** Expands open/low/high/close rows (sorted by time) into up to 4 points each at their real times. */
export function expandDayPoints(
  rows: readonly DayPoints[],
  since?: number,
): { takenAt: number; totalUsd: number }[] {
  const out: { takenAt: number; totalUsd: number }[] = [];
  for (const r of rows) {
    const day: [number, number][] = [
      [r.openAt, r.openUsd],
      [r.minAt, r.minUsd],
      [r.maxAt, r.maxUsd],
      [r.closeAt, r.closeUsd],
    ];
    day.sort((a, b) => a[0] - b[0]);
    let prevT: number | undefined;
    for (const [t, v] of day) {
      // Close is already inside the window via WHERE; earlier points of a partial day are not.
      if (since != null && t < since) continue;
      if (t === prevT) continue; // one snapshot can fill several roles
      prevT = t;
      out.push({ takenAt: t, totalUsd: v });
    }
  }
  return out;
}
