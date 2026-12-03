import { type BalanceKind, Note } from "@folio/connectors-basic";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { chunk, type DbClient } from "../client";
import { type Drizzle, rowsOf } from "../connect";
import type { NotFound } from "../errors";
import { accounts, snapshotBalances, snapshots } from "../schema";
import type { Snapshot, SnapshotBalance } from "../schema/types";
import {
  queryDailyPointsByAccount,
  recomputeDailyTotal,
  upsertDailyTotal,
  utcDay,
} from "./daily-totals";
import {
  ACCOUNT_SAMPLED_BUCKETS,
  extraStepsSql,
  HISTORY_SAMPLED_BUCKETS,
  queryCarryInTotals,
  queryDailyTotalsInScope,
  querySampledPointsByAccount,
  querySampledSteps,
  querySampledTotalsInScope,
} from "./history-minmax";
import { assertAccountOwned } from "./ownership";

// Snapshots: the balance slice written by each sync, plus total / history / paging reads.

// 10 bind parameters per balance row against Postgres' cap of 65,535 per statement: an account
// with thousands of holdings must not fail its sync on that.
const BALANCE_ROWS_PER_INSERT = 1_000;

// Collapse bucket: must equal the reader's finest bucket (one hour, last point wins), cut on
// absolute clock hours (`floor(t / HOUR)`), not "within an hour of the previous snapshot".
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// Kinds the app's `viewKind` doesn't count as spot (everything else falls back to spot). Per-token
// value history counts spot only, matching the holdings aggregation.
const NON_SPOT_KINDS = ["defi", "perp", "perp_equity", "perp_position"] as const;

export interface SnapshotBalanceInput {
  amount: number;
  usdValue: number;
  kind: BalanceKind;
  // Optional: files from older export versions lack it.
  platform?: string;
  selfPrice?: number; // provider-reported unit price
  // Token row id resolved before writing; display name is read from the token row. Optional only
  // because the import path's balance type is; import drops balances it can't map.
  tokenId?: string;
  meta?: Record<string, unknown>;
  note?: Note;
}

export interface WriteSnapshotInput {
  takenAt: number;
  totalUsd: number;
  note?: Note[];
  balances: SnapshotBalanceInput[];
}

// note is parsed into a single Note (missing/corrupt -> omitted).
export type SnapshotBalanceView = Omit<SnapshotBalance, "note"> & { note?: Note };

export interface SnapshotWithBalances {
  snapshot: Snapshot;
  note?: Note[]; // parsed from snapshot.note (missing/corrupt -> omitted)
  balances: SnapshotBalanceView[];
}

function parseBalanceNote(raw: string | null): Note | undefined {
  if (!raw) return undefined;
  try {
    const r = Note.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

function parseMeta(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseAccountNote(raw: string | null): Note[] | undefined {
  if (!raw) return undefined;
  try {
    const r = Note.array().safeParse(JSON.parse(raw));
    return r.success && r.data.length > 0 ? r.data : undefined;
  } catch {
    return undefined;
  }
}

export interface SnapshotTotal {
  accountId: string;
  takenAt: number;
  totalUsd: number;
}

/**
 * Compact positional tuples with note / meta left as raw JSON; parsing happens in the browser.
 * This read runs twice per page load: tuples keep the payload small, and skipping the per-row
 * parse + re-serialisation keeps the server out of the way.
 */
export type SnapshotRawRow = [
  accountId: string,
  takenAt: number,
  totalUsd: number,
  note: string | null,
];
/** First column is the snapshot's account. */
export type BalanceRawRow = [
  accountId: string,
  id: string,
  amount: number,
  usdValue: number,
  kind: string,
  selfPrice: number | null,
  platform: string | null,
  tokenId: string | null,
  metaJson: string | null,
  // Display-only (a wallet, a lock): tells apart two rows of one token in an account.
  note?: string | null,
];
export interface SnapshotRawRows {
  snapshots: SnapshotRawRow[];
  balances: BalanceRawRow[];
}

// The public columns of a snapshot row: `seq` stays inside the package.
interface SnapshotPageCursor {
  takenAt: number;
  id: string;
}

const snapshotColumns = {
  id: snapshots.id,
  accountId: snapshots.accountId,
  takenAt: snapshots.takenAt,
  totalUsd: snapshots.totalUsd,
  note: snapshots.note,
};

export const makeSnapshotStore = (client: DbClient["Service"], userId: string) => {
  // Each account's latest snapshot within the optional `[floor, upTo]` window, as a derived table
  // to join against. One backwards walk of the (account_id, taken_at, seq) index per account, so
  // the cost follows the number of accounts, not the length of their history; `seq` makes the
  // later write win a same-millisecond tie.
  const latestPerAccount = (db: Drizzle, bounds?: { upTo?: number; floor?: number }) => {
    const x = alias(snapshots, "x");
    const conds = [eq(x.accountId, accounts.id)];
    if (bounds?.upTo != null) conds.push(lte(x.takenAt, bounds.upTo));
    if (bounds?.floor != null) conds.push(gte(x.takenAt, bounds.floor));
    return db
      .select({
        id: x.id,
        accountId: x.accountId,
        takenAt: x.takenAt,
        totalUsd: x.totalUsd,
        note: x.note,
      })
      .from(x)
      .where(and(...conds))
      .orderBy(desc(x.takenAt), desc(x.seq))
      .limit(1)
      .as("latest");
  };

  /** Raw variant of `latestWithBalances`: positional tuples, JSON left unparsed. */
  const latestRawRows = (bounds?: {
    upTo?: number;
    floor?: number;
  }): Effect.Effect<SnapshotRawRows> =>
    client.query(async (db) => {
      const latest = latestPerAccount(db, bounds);
      const snaps = await db
        .select({
          accountId: latest.accountId,
          takenAt: latest.takenAt,
          totalUsd: latest.totalUsd,
          note: latest.note,
        })
        .from(accounts)
        .innerJoinLateral(latest, sql`true`)
        .where(eq(accounts.userId, userId));
      if (snaps.length === 0) return { snapshots: [], balances: [] };
      const balances = await db
        .select({
          accountId: latest.accountId,
          id: snapshotBalances.id,
          amount: snapshotBalances.amount,
          usdValue: snapshotBalances.usdValue,
          kind: snapshotBalances.kind,
          selfPrice: snapshotBalances.selfPrice,
          platform: snapshotBalances.platform,
          tokenId: snapshotBalances.tokenId,
          metaJson: snapshotBalances.metaJson,
          note: snapshotBalances.note,
        })
        .from(accounts)
        .innerJoinLateral(latest, sql`true`)
        .innerJoin(snapshotBalances, eq(snapshotBalances.snapshotId, latest.id))
        .where(eq(accounts.userId, userId));
      return {
        snapshots: snaps.map((s): SnapshotRawRow => [s.accountId, s.takenAt, s.totalUsd, s.note]),
        balances: balances.map(
          (b): BalanceRawRow => [
            b.accountId,
            b.id,
            b.amount,
            b.usdValue,
            b.kind,
            b.selfPrice,
            b.platform,
            b.tokenId,
            b.metaJson,
            b.note,
          ],
        ),
      };
    });

  /**
   * Each account's latest snapshot within the optional `[floor, upTo]` window, plus its balances.
   * Accounts with no snapshot in the window are absent, which the reader takes as "no observation".
   * Constant query count regardless of account count.
   */
  const latestWithBalances = (bounds?: {
    upTo?: number;
    floor?: number;
  }): Effect.Effect<SnapshotWithBalances[]> =>
    Effect.gen(function* () {
      const snaps = yield* client.query((db) => {
        const latest = latestPerAccount(db, bounds);
        return db
          .select({
            id: latest.id,
            accountId: latest.accountId,
            takenAt: latest.takenAt,
            totalUsd: latest.totalUsd,
            note: latest.note,
          })
          .from(accounts)
          .innerJoinLateral(latest, sql`true`)
          .where(eq(accounts.userId, userId));
      });
      if (snaps.length === 0) return [];

      // Joined through the same derived table rather than `IN (ids...)`: no bind parameter per account.
      const balanceRows = yield* client.query((db) => {
        const latest = latestPerAccount(db, bounds);
        return db
          .select(getTableColumns(snapshotBalances))
          .from(accounts)
          .innerJoinLateral(latest, sql`true`)
          .innerJoin(snapshotBalances, eq(snapshotBalances.snapshotId, latest.id))
          .where(eq(accounts.userId, userId));
      });

      const bySnapshot = new Map<string, SnapshotBalanceView[]>();
      for (const b of balanceRows) {
        const { note, ...rest } = b;
        const view: SnapshotBalanceView = { ...rest, note: parseBalanceNote(note) };
        const arr = bySnapshot.get(b.snapshotId);
        if (arr) arr.push(view);
        else bySnapshot.set(b.snapshotId, [view]);
      }
      return snaps.map((snapshot) => ({
        snapshot,
        note: parseAccountNote(snapshot.note),
        balances: bySnapshot.get(snapshot.id) ?? [],
      }));
    });

  return {
    /**
     * Atomic write of snapshot + balances + daily rollup (one transaction). Returns the snapshot id.
     *
     * `collapseSameHour` deletes an existing snapshot in the same clock hour first, keeping one per
     * account per hour: charts only show the last point per hour anyway, and nothing else caps
     * write frequency. Off by default because imports go through here too, and an import restores
     * historical facts that must not be collapsed: forgetting to enable it costs space, forgetting
     * to disable it loses data.
     */
    write: (
      accountId: string,
      input: WriteSnapshotInput,
      opts?: { collapseSameHour?: boolean },
    ): Effect.Effect<string, NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        const snapshotId = crypto.randomUUID();
        const balanceRows = input.balances.map((b) => ({
          id: crypto.randomUUID(),
          snapshotId,
          amount: b.amount,
          usdValue: b.usdValue,
          kind: b.kind,
          selfPrice: b.selfPrice ?? null,
          platform: b.platform ?? null,
          // Column is NOT NULL while the input type is optional: a missing id fails the constraint
          // instead of being written.
          tokenId: (b.tokenId ?? null) as string,
          metaJson: b.meta ? JSON.stringify(b.meta) : null,
          note: b.note ? JSON.stringify(b.note) : null,
        }));
        const hourStart = Math.floor(input.takenAt / HOUR_MS) * HOUR_MS;
        yield* client.transaction(async (tx) => {
          // Delete before insert, in the same transaction: reversed, it would delete the new row
          // too (same hour); committed separately, a failure leaves the hour empty. Balances go
          // via ON DELETE CASCADE.
          if (opts?.collapseSameHour) {
            await tx
              .delete(snapshots)
              .where(
                and(
                  eq(snapshots.accountId, accountId),
                  gte(snapshots.takenAt, hourStart),
                  lt(snapshots.takenAt, hourStart + HOUR_MS),
                ),
              );
          }
          await tx.insert(snapshots).values({
            id: snapshotId,
            accountId,
            takenAt: input.takenAt,
            totalUsd: input.totalUsd,
            note: input.note && input.note.length > 0 ? JSON.stringify(input.note) : null,
          });
          for (const part of chunk(balanceRows, BALANCE_ROWS_PER_INSERT)) {
            await tx.insert(snapshotBalances).values(part);
          }
          // Daily rollup lands with the snapshot. After a collapse the deleted row may have been
          // the day's extreme, so recompute the whole day; plain appends only merge in.
          await (opts?.collapseSameHour
            ? recomputeDailyTotal(tx, accountId, utcDay(input.takenAt))
            : upsertDailyTotal(tx, accountId, input.takenAt, input.totalUsd));
        });
        return snapshotId;
      }),

    listByAccount: (accountId: string): Effect.Effect<Snapshot[], NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        return yield* client.query((db) =>
          db
            .select(snapshotColumns)
            .from(snapshots)
            .where(eq(snapshots.accountId, accountId))
            .orderBy(desc(snapshots.takenAt)),
        );
      }),

    /**
     * Single-account curve: just (takenAt, totalUsd) ascending, windowed in WHERE so a long-synced
     * account doesn't ship its whole history. Separate from `listByAccount`, which returns full rows
     * including JSON columns.
     */
    listTotalsByAccount: (
      accountId: string,
      since?: number,
    ): Effect.Effect<{ takenAt: number; totalUsd: number }[], NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        return yield* client.query((db) =>
          db
            .select({ takenAt: snapshots.takenAt, totalUsd: snapshots.totalUsd })
            .from(snapshots)
            .where(
              since == null
                ? eq(snapshots.accountId, accountId)
                : and(eq(snapshots.accountId, accountId), gte(snapshots.takenAt, since)),
            )
            .orderBy(asc(snapshots.takenAt)),
        );
      }),

    /** Mid windows (7 days to 1 year): daily open/min/max/close, at most 4 points per day. */
    listDailyTotalsByAccount: (
      accountId: string,
      since?: number,
    ): Effect.Effect<{ takenAt: number; totalUsd: number }[], NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        return yield* client.query((db) => queryDailyPointsByAccount(db, accountId, since));
      }),

    /** Long windows (1y / all): bucketed in SQL; capped row count, extremes kept, no downsampling. */
    listSampledTotalsByAccount: (
      accountId: string,
      since?: number,
      buckets = ACCOUNT_SAMPLED_BUCKETS,
    ): Effect.Effect<{ takenAt: number; totalUsd: number }[], NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        return yield* client.query((db) =>
          querySampledPointsByAccount(db, accountId, since, buckets),
        );
      }),

    /** Mid windows: carry-in plus each account's daily open and close; shaped like `listTotals`. */
    listDailyTotals: (
      accountIds: readonly string[],
      since?: number,
    ): Effect.Effect<SnapshotTotal[]> =>
      client.query((db) => queryDailyTotalsInScope(db, userId, accountIds, since)),

    /**
     * Long windows: see `querySampledSteps`. At most 3 x buckets + 1 rows per account; shaped like
     * `listTotals`. `extra` carries manual accounts' steps so they join candidate picking too.
     */
    listSampledTotals: (
      accountIds: readonly string[],
      since?: number,
      buckets = HISTORY_SAMPLED_BUCKETS,
      extra: readonly SnapshotTotal[] = [],
    ): Effect.Effect<SnapshotTotal[]> =>
      client.query((db) =>
        querySampledTotalsInScope(db, userId, accountIds, since, buckets, extra),
      ),

    /**
     * Per-token spot value history: per (account x snapshot) sum, shaped like `listTotals`.
     * Summing and the spot test happen in SQL instead of reading every balance row into the server.
     * The spot test must match the app's `viewKind(kind) === "spot"`.
     *
     * `bucket`: "snapshot" = one row per snapshot (windows <= 7 days); "day" = last row per UTC day;
     * "sampled" = `querySampledSteps` on the cross-account timeline (1y / all).
     * Only `accountIds` count (the caller's portfolio view); an empty list reads nothing.
     * `extra` carries manual accounts' steps: passed through for "snapshot" / "day" (already one
     * point per day), joined into candidate picking for "sampled", as in `listSampledTotals`.
     */
    listTokenValueTotals: (
      tokenId: string,
      accountIds: readonly string[],
      since: number | undefined,
      bucket: "snapshot" | "day" | "sampled",
      extra: readonly SnapshotTotal[] = [],
    ): Effect.Effect<SnapshotTotal[]> =>
      client.query(async (db) => {
        if (accountIds.length === 0 && extra.length === 0) return [];
        const inScope =
          accountIds.length === 0
            ? sql`false`
            : sql`a.id IN (${sql.join(
                accountIds.map((id) => sql`${id}`),
                sql`, `,
              )})`;
        const perSnapshot = sql`
          SELECT s.account_id, s.taken_at, SUM(b.usd_value) AS total
          FROM ${snapshotBalances} b
          JOIN ${snapshots} s ON s.id = b.snapshot_id
          JOIN ${accounts} a ON a.id = s.account_id
          WHERE a.user_id = ${userId}
            AND ${inScope}
            AND b.token_id = ${tokenId}
            AND b.kind NOT IN (${sql.join(
              NON_SPOT_KINDS.map((k) => sql`${k}`),
              sql`, `,
            )})${since != null ? sql` AND s.taken_at >= ${since}` : sql``}
          GROUP BY s.id`;
        // Keeping only the last row per bucket would drop spikes mid-bucket, hence candidate sampling.
        if (bucket === "sampled") {
          return querySampledSteps(
            db,
            sql`tp AS (${perSnapshot}),
            p AS (SELECT account_id, taken_at AS t, total AS v, 1 AS ord FROM tp${extraStepsSql(extra)})`,
            HISTORY_SAMPLED_BUCKETS,
          );
        }
        // bigint / bigint truncates, giving the UTC day index.
        const bucketExpr =
          bucket === "snapshot" ? sql`p.taken_at` : sql`p.taken_at / ${DAY_MS}::bigint`;
        const rows = await rowsOf<{ account_id: string; taken_at: number | string; total: number }>(
          db,
          sql`
          WITH p AS (${perSnapshot}),
          ranked AS (
            SELECT p.account_id, p.taken_at, p.total,
              ROW_NUMBER() OVER (
                PARTITION BY p.account_id, ${bucketExpr} ORDER BY p.taken_at DESC
              ) AS rn
            FROM p
          )
          SELECT account_id, taken_at, total FROM ranked WHERE rn = 1 ORDER BY taken_at
        `,
        );
        // `execute` skips drizzle's decoders, and postgres.js hands a `bigint` back as a string.
        return [
          ...rows.map((r) => ({
            accountId: r.account_id,
            takenAt: Number(r.taken_at),
            totalUsd: r.total,
          })),
          ...extra,
        ].sort((a, b) => a.takenAt - b.takenAt);
      }),

    /** Totals only (no balances); the browser rebuilds the step series. */
    listTotals: (since?: number): Effect.Effect<SnapshotTotal[]> =>
      client.query(async (db) => {
        const windowRows = await db
          .select({
            accountId: snapshots.accountId,
            takenAt: snapshots.takenAt,
            totalUsd: snapshots.totalUsd,
          })
          .from(snapshots)
          .innerJoin(accounts, eq(accounts.id, snapshots.accountId))
          .where(
            since == null
              ? eq(accounts.userId, userId)
              : and(eq(accounts.userId, userId), gte(snapshots.takenAt, since)),
          )
          .orderBy(asc(snapshots.takenAt));
        // Carry-in keeps stale accounts on the curve (see queryCarryInTotals). It must come before
        // windowRows: on a tie at `since` the browser's stable sort lets the real row win.
        if (since == null) return windowRows;
        const carryIn = await queryCarryInTotals(db, userId, null, since);
        return [...carryIn, ...windowRows];
      }),

    latest: (): Effect.Effect<SnapshotWithBalances[]> => latestWithBalances(),

    /** One account's newest snapshot as rows a new snapshot can be written from; undefined = none. */
    latestOf: (
      accountId: string,
    ): Effect.Effect<{ takenAt: number; balances: SnapshotBalanceInput[] } | undefined> =>
      Effect.gen(function* () {
        const snaps = yield* client.query((db) =>
          db
            .select({ id: snapshots.id, takenAt: snapshots.takenAt })
            .from(snapshots)
            .innerJoin(accounts, eq(accounts.id, snapshots.accountId))
            .where(and(eq(snapshots.accountId, accountId), eq(accounts.userId, userId)))
            .orderBy(desc(snapshots.takenAt), desc(snapshots.seq))
            .limit(1),
        );
        const snap = snaps[0];
        if (!snap) return undefined;
        const rows = yield* client.query((db) =>
          db.select().from(snapshotBalances).where(eq(snapshotBalances.snapshotId, snap.id)),
        );
        return {
          takenAt: snap.takenAt,
          balances: rows.map(
            (b): SnapshotBalanceInput => ({
              amount: b.amount,
              usdValue: b.usdValue,
              kind: b.kind,
              platform: b.platform ?? undefined,
              selfPrice: b.selfPrice ?? undefined,
              tokenId: b.tokenId,
              meta: parseMeta(b.metaJson),
              note: parseBalanceNote(b.note),
            }),
          ),
        };
      }),

    /**
     * The 24h P&L baseline: each account's latest snapshot at or before `t` (never after, which would
     * silently shorten the window) and not before `floor`. Accounts with nothing in the window are
     * absent, so the reader treats their change as 0 instead of comparing to a very old value.
     */
    asOf: (t: number, floor: number): Effect.Effect<SnapshotWithBalances[]> =>
      latestWithBalances({ upTo: t, floor }),

    /** Raw variant of `latest()` (compact tuples, JSON unparsed). */
    latestRaw: (): Effect.Effect<SnapshotRawRows> => latestRawRows(),

    /** Raw variant of `asOf`. */
    asOfRaw: (t: number, floor: number): Effect.Effect<SnapshotRawRows> =>
      latestRawRows({ upTo: t, floor }),

    /**
     * For export: one account's snapshots after `after`, ordered by takenAt, then id. Keyset paging
     * per account walks the (account_id, taken_at) index, so each page costs the same however deep.
     */
    listPage: (
      accountId: string,
      limit: number,
      after?: SnapshotPageCursor,
    ): Effect.Effect<Snapshot[]> =>
      client.query((db) =>
        db
          .select(snapshotColumns)
          .from(snapshots)
          .innerJoin(accounts, eq(accounts.id, snapshots.accountId))
          .where(
            and(
              eq(snapshots.accountId, accountId),
              eq(accounts.userId, userId),
              after
                ? sql`(${snapshots.takenAt}, ${snapshots.id}) > (${after.takenAt}, ${after.id})`
                : undefined,
            ),
          )
          .orderBy(asc(snapshots.takenAt), asc(snapshots.id))
          .limit(limit),
      ),

    /**
     * Caller keeps ids within the export page size. Takes no userId: it is only called after
     * `listPage` has already scoped the ids to the user.
     */
    balancesFor: (snapshotIds: string[]): Effect.Effect<SnapshotBalance[]> =>
      snapshotIds.length === 0
        ? Effect.succeed([])
        : client.query((db) =>
            db
              .select()
              .from(snapshotBalances)
              .where(inArray(snapshotBalances.snapshotId, snapshotIds)),
          ),

    /**
     * Clears display notes on old snapshots; returns counts. `olderThan` is epoch ms.
     * Only notes: `meta_json` is read by shared logic (24h P&L, kind detection), so clearing it would
     * corrupt history. Each account's latest snapshot is never cleared, or stopped accounts would lose
     * their only notes.
     */
    pruneNotes: (olderThan: number): Effect.Effect<{ snapshots: number; balances: number }> =>
      Effect.gen(function* () {
        // EXISTS a newer snapshot of the same account: uses the (account_id, taken_at) index directly.
        const notLatest = sql`exists (
            select 1 from ${snapshots} newer
            where newer.account_id = ${snapshots.accountId}
              and newer.taken_at > ${snapshots.takenAt}
          )`;
        const stale = (db: Drizzle) =>
          db
            .select({ id: snapshots.id })
            .from(snapshots)
            .innerJoin(accounts, eq(accounts.id, snapshots.accountId))
            .where(and(eq(accounts.userId, userId), lt(snapshots.takenAt, olderThan), notLatest));

        // Count then update instead of `UPDATE ... RETURNING`: the first run after deploy touches
        // tens of thousands of rows, and RETURNING would materialise them all just for a count.
        // Not atomic, so concurrent writes can skew the logged count slightly; each UPDATE is
        // idempotent via `note IS NOT NULL`.
        const [snapCount] = yield* client.query((db) =>
          db
            .select({ n: count() })
            .from(snapshots)
            .where(and(isNotNull(snapshots.note), inArray(snapshots.id, stale(db)))),
        );
        const [balCount] = yield* client.query((db) =>
          db
            .select({ n: count() })
            .from(snapshotBalances)
            .where(
              and(
                isNotNull(snapshotBalances.note),
                inArray(snapshotBalances.snapshotId, stale(db)),
              ),
            ),
        );

        // Snapshots last: `stale` doesn't look at notes, so the order is free, and one transaction
        // keeps a snapshot's note and its balances' notes together.
        yield* client.transaction(async (tx) => {
          await tx
            .update(snapshotBalances)
            .set({ note: null })
            .where(
              and(
                isNotNull(snapshotBalances.note),
                inArray(snapshotBalances.snapshotId, stale(tx)),
              ),
            );
          await tx
            .update(snapshots)
            .set({ note: null })
            .where(and(isNotNull(snapshots.note), inArray(snapshots.id, stale(tx))));
        });
        return { snapshots: snapCount?.n ?? 0, balances: balCount?.n ?? 0 };
      }),
  };
};
