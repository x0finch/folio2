import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { user } from "../../src/pg/schema/auth";
import { db, forDomain } from "./harness";

// Large values must not drop a whole write: after precompute moved into this table, one key holds a whole overview JSON and a portfolio writes ~10 keys at once. A failed write is swallowed upstream (returns false), so keys would never fill. `putMany` is one statement, and this pins that every key survives, whole.

const cache = forDomain((db) => db.cache);

const USER = "cache-user";
const OTHER = "cache-other";

async function resetUser(userId: string): Promise<void> {
  await db.delete(user).where(eq(user.id, userId));
  await db.insert(user).values({
    id: userId,
    name: userId,
    email: `${userId}@example.com`,
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

beforeEach(async () => {
  await resetUser(USER);
  await resetUser(OTHER);
});

/** A value "as large as an overview"; `kb` is roughly the KB count. */
const blob = (kb: number) => ({
  rows: Array.from({ length: kb * 8 }, (_, i) => ({ i, s: "0123456789abcdef" })),
});

describe("cache putMany", () => {
  it("ten large values written at once: none are lost", async () => {
    // Ten 200KB values ~2MB in one statement.
    const writes = Array.from({ length: 10 }, (_, i) => ({
      key: `big:${i}`,
      value: blob(200),
      ttlMs: 60_000,
    }));

    await cache(USER).putMany(writes);

    const got = await cache(USER).getMany(writes.map((w) => w.key));
    expect(got.size).toBe(10);
    // Spot-check two contents: counting rows alone would miss a half-written value.
    for (const k of ["big:0", "big:9"]) {
      expect((got.get(k)?.value as ReturnType<typeof blob>).rows).toHaveLength(200 * 8);
    }
  });

  it("a key given twice in one call keeps its last write", async () => {
    await cache(USER).putMany([
      { key: "k", value: "first", ttlMs: 1 },
      { key: "other", value: 1, ttlMs: 60_000 },
      { key: "k", value: "last", ttlMs: 60_000 },
    ]);

    const got = await cache(USER).getMany(["k", "other"]);
    expect(got.get("k")).toEqual({ value: "last", stale: false });
    expect(got.get("other")?.value).toBe(1);
  });

  // Strings from third parties (token names) arrive with whatever bytes the chain holds; the value column must take anything `JSON.stringify` emits.
  it("round-trips key order, a NUL escape and a lone surrogate", async () => {
    const value = { z: 1, a: "nul:\u0000", lone: "\ud83d", nested: { b: 1, a: 2 } };
    await cache(USER).put("odd", value, 60_000);

    const got = (await cache(USER).getMany(["odd"])).get("odd")?.value as typeof value;
    expect(got).toEqual(value);
    expect(Object.keys(got)).toEqual(["z", "a", "lone", "nested"]);
    expect(Object.keys(got.nested)).toEqual(["b", "a"]);
  });

  it("isolated per user: another user's same-named key isn't readable", async () => {
    await cache(OTHER).putMany([{ key: "mine", value: "theirs", ttlMs: 60_000 }]);

    expect((await cache(USER).getMany(["mine"])).size).toBe(0);
  });
});
