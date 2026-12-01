import { and, eq, inArray, sql } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
import { chunk, type DbClient } from "../client";
import type { Drizzle } from "../connect";
import { userCache } from "../schema";

// Per-user KV cache; values are JSON, opaque to db, and key shapes belong to the callers.
// Sync-round keys live in the same table but bypass this store: their writes are conditional on
// the round id, which `put` can't express.
// Expired rows are kept and read back as stale (SWR): callers decide whether to refresh.

export interface CacheWrite {
  key: string;
  value: unknown;
  ttlMs: number;
}

export interface CacheEntry {
  value: unknown;
  stale: boolean;
}

// Shared by `put` and `putMany` so both write identical rows.
const upsert = (db: Drizzle, userId: string, writes: readonly CacheWrite[], now: number) =>
  db
    .insert(userCache)
    .values(
      writes.map((w) => ({
        userId,
        k: w.key,
        v: JSON.stringify(w.value),
        expiresAt: now + w.ttlMs,
      })),
    )
    .onConflictDoUpdate({
      target: [userCache.userId, userCache.k],
      set: { v: sql`excluded.v`, expiresAt: sql`excluded.expires_at` },
    });

export const makeUserCacheStore = (client: DbClient["Service"], userId: string) => {
  // A corrupt value is treated as a miss: the next access refetches it instead of crashing the page.
  const decode = (row: { v: string; expiresAt: number }, now: number): CacheEntry | undefined => {
    try {
      return { value: JSON.parse(row.v), stale: row.expiresAt <= now };
    } catch {
      return undefined;
    }
  };

  return {
    /** Miss and corrupt value both yield `none`. */
    get: (key: string): Effect.Effect<Option.Option<CacheEntry>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* client.query((db) =>
          db
            .select({ v: userCache.v, expiresAt: userCache.expiresAt })
            .from(userCache)
            .where(and(eq(userCache.userId, userId), eq(userCache.k, key))),
        );
        const row = rows[0];
        return Option.fromNullishOr(row ? decode(row, now) : undefined);
      }),

    /** Missing keys are absent from the result. */
    getMany: (keys: readonly string[]): Effect.Effect<Map<string, CacheEntry>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const out = new Map<string, CacheEntry>();
        const parts = chunk([...new Set(keys)]).filter((p) => p.length > 0);
        const batches = yield* Effect.forEach(parts, (part) =>
          client.query((db) =>
            db
              .select({ k: userCache.k, v: userCache.v, expiresAt: userCache.expiresAt })
              .from(userCache)
              .where(and(eq(userCache.userId, userId), inArray(userCache.k, part))),
          ),
        );
        for (const rows of batches) {
          for (const row of rows) {
            const entry = decode(row, now);
            if (entry) out.set(row.k, entry);
          }
        }
        return out;
      }),

    put: (key: string, value: unknown, ttlMs: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* client.query((db) => upsert(db, userId, [{ key, value, ttlMs }], now));
      }),

    /** One statement, so atomic. A key given twice keeps its last write. */
    putMany: (writes: readonly CacheWrite[]): Effect.Effect<void> =>
      Effect.gen(function* () {
        // Postgres rejects an upsert that touches the same row twice in one statement.
        const last = [...new Map(writes.map((w) => [w.key, w])).values()];
        if (last.length === 0) return;
        const now = yield* Clock.currentTimeMillis;
        yield* client.query((db) => upsert(db, userId, last, now));
      }),
  };
};
