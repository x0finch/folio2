import { eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { provideCurrentUser } from "../../src/current-user";
import { connectTo, provideDbClient } from "../../src/pg/client";
import { Database } from "../../src/pg/database";
import {
  accounts,
  manualActivity,
  portfolioAccounts,
  snapshotBalances,
  snapshots,
  tokenRefs,
  tokens,
  userDataVersion,
} from "../../src/pg/schema";
import { user } from "../../src/pg/schema/auth";
import { connection, db, forDomain, forOracle, rows } from "./harness";

// Multi-statement ops are transactions: when a later statement fails, the earlier ones must leave nothing behind, including what their triggers wrote.

const USER = "user-tx";
const NAMER = "coingecko";

const accountsOf = forDomain((d) => d.accounts);
const snapshotsOf = forDomain((d) => d.snapshots);
const manualOf = forDomain((d) => d.manual);
const tokensOf = forOracle((d) => d.tokens);

const count = async (table: string): Promise<number> =>
  (await rows<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`)))[0].n;

const version = async (): Promise<number> =>
  (await db.select().from(userDataVersion).where(eq(userDataVersion.userId, USER)))[0]?.version ??
  0;

beforeEach(async () => {
  await db.delete(user).where(eq(user.id, USER));
  await db.insert(user).values({
    id: USER,
    name: USER,
    email: `${USER}@example.com`,
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

describe("the bridge", () => {
  it("commits what the callback wrote and returns its value", async () => {
    const client = connectTo(db);
    const out = await Effect.runPromise(
      client.transaction(async (tx) => {
        await tx
          .insert(accounts)
          .values({ id: "a1", userId: USER, connectorId: "manual", label: "a", createdAt: 0 });
        return "done";
      }),
    );
    expect(out).toBe("done");
    expect(await count("accounts")).toBe(1);
  });

  it("a statement failing midway rolls back the ones before it, and the failure is a defect", async () => {
    const client = connectTo(db);
    const exit = await Effect.runPromiseExit(
      client.transaction(async (tx) => {
        await tx
          .insert(accounts)
          .values({ id: "a1", userId: USER, connectorId: "manual", label: "a", createdAt: 0 });
        // No such portfolio: the FK rejects it.
        await tx.insert(portfolioAccounts).values({ portfolioId: "missing", accountId: "a1" });
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await count("accounts")).toBe(0);
    expect(await version()).toBe(0);
  });
});

describe("ops that fail midway leave nothing behind", () => {
  it("snapshot write: a balance without a token id fails after the snapshot row was inserted", async () => {
    const acc = await accountsOf(USER).create({ connectorId: "manual", label: "a", creds: null });
    await snapshotsOf(USER).write(acc.id, {
      takenAt: 3_600_000,
      totalUsd: 1,
      balances: [{ amount: 1, usdValue: 1, kind: "spot", tokenId: "t" }],
    });
    const before = {
      version: await version(),
      daily: await rows(sql`select * from account_daily_totals`),
    };

    await expect(
      snapshotsOf(USER).write(
        acc.id,
        {
          takenAt: 3_600_001,
          totalUsd: 999,
          balances: [
            { amount: 1, usdValue: 1, kind: "spot", tokenId: "t" },
            { amount: 1, usdValue: 1, kind: "spot" }, // legacy shape: violates NOT NULL
          ],
        },
        // The same-hour snapshot is deleted first; the rollback has to bring it back.
        { collapseSameHour: true },
      ),
    ).rejects.toThrow();

    expect(
      await db.select({ t: snapshots.takenAt, usd: snapshots.totalUsd }).from(snapshots),
    ).toEqual([{ t: 3_600_000, usd: 1 }]);
    expect(await db.select().from(snapshotBalances)).toHaveLength(1);
    expect(await rows(sql`select * from account_daily_totals`)).toEqual(before.daily);
    expect(await version()).toBe(before.version);
  });

  it("manual batch: a failing activity undoes the symbol edit made before it", async () => {
    const acc = await accountsOf(USER).create({ connectorId: "manual", label: "a", creds: null });
    const tokenId = await tokensOf(USER, NAMER).create({ symbol: "BTC" }, []);
    const before = await version();

    await expect(
      manualOf(USER).commitBatch({
        accountId: acc.id,
        declare: [{ id: tokenId, symbol: "XBT" }],
        // A null amount violates NOT NULL: it stands for "the insert fails".
        activities: [{ tokenId, kind: "add", amount: null as unknown as number, occurredAt: 1 }],
      }),
    ).rejects.toThrow();

    expect((await db.select().from(tokens).where(eq(tokens.id, tokenId)))[0].symbol).toBe("BTC");
    expect(await db.select().from(manualActivity)).toEqual([]);
    expect(await version()).toBe(before);
  });

  it("token create: two refs under one namer break the unique index, and the token row goes with them", async () => {
    await expect(
      tokensOf(USER, NAMER).create({ symbol: "DUP" }, [
        "coingecko/issued:one",
        "coingecko/issued:two",
      ]),
    ).rejects.toThrow();

    expect(await db.select().from(tokens)).toEqual([]);
    expect(await db.select().from(tokenRefs)).toEqual([]);
  });
});

describe("a user's transactions run one at a time", () => {
  it("concurrent same-hour syncs of one account leave exactly one snapshot and a rollup that matches it", async () => {
    const acc = await accountsOf(USER).create({ connectorId: "manual", label: "a", creds: null });
    const writeAt = (ms: number, usd: number) =>
      Effect.flatMap(Database, (d) =>
        d.snapshots.write(
          acc.id,
          { takenAt: 7_200_000 + ms, totalUsd: usd, balances: [] },
          { collapseSameHour: true },
        ),
      );

    await Effect.runPromise(
      Effect.all(
        Array.from({ length: 8 }, (_, i) => writeAt(i, 100 + i)),
        { concurrency: "unbounded" },
      ).pipe(Effect.provide(Database.layer), provideCurrentUser(USER), provideDbClient(connection)),
    );

    const left = await db.select({ t: snapshots.takenAt, usd: snapshots.totalUsd }).from(snapshots);
    expect(left).toHaveLength(1);
    expect(
      await rows(
        sql`select close_at::float8 as t, close_usd as usd, min_usd, max_usd from account_daily_totals`,
      ),
    ).toEqual([{ t: left[0].t, usd: left[0].usd, min_usd: left[0].usd, max_usd: left[0].usd }]);
  });
});
