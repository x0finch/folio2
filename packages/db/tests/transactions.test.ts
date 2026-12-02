import { eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { connectTo, provideDbClient } from "../src/client";
import { provideCurrentUser } from "../src/current-user";
import { Database, type DbRequest, inOneTransaction } from "../src/database";
import { NotFound } from "../src/errors";
import {
  accounts,
  manualActivity,
  portfolioAccounts,
  snapshotBalances,
  snapshots,
  tokenRefs,
  tokens,
  userDataVersion,
} from "../src/schema";
import { user } from "../src/schema/auth";
import { connection, db, forDomain, forOracle, rows } from "./harness";

// Multi-statement ops are transactions: when a later statement fails, the earlier ones must leave nothing behind, including what their triggers wrote.

const USER = "user-tx";
const OTHER = "user-tx-other";
const NAMER = "coingecko";

const accountsOf = forDomain((d) => d.accounts);
const snapshotsOf = forDomain((d) => d.snapshots);
const manualOf = forDomain((d) => d.manual);
const portfoliosOf = forDomain((d) => d.portfolios);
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

  it("manual account create: a failing opening activity leaves no account, membership or symbol edit", async () => {
    const tokenId = await tokensOf(USER, NAMER).create({ symbol: "BTC" }, []);
    await portfoliosOf(USER).ensureDefault();
    const before = await version();

    await expect(
      manualOf(USER).createAccount(
        { connectorId: "manual", label: "cash", creds: null },
        {
          declare: [{ id: tokenId, symbol: "XBT" }],
          // A null amount violates NOT NULL: it stands for "the last insert fails".
          activities: [{ tokenId, kind: "set", amount: null as unknown as number, occurredAt: 1 }],
        },
      ),
    ).rejects.toThrow();

    expect(await count("accounts")).toBe(0);
    expect(await db.select().from(portfolioAccounts)).toEqual([]);
    expect(await db.select().from(manualActivity)).toEqual([]);
    expect((await db.select().from(tokens).where(eq(tokens.id, tokenId)))[0].symbol).toBe("BTC");
    expect(await version()).toBe(before);
  });

  it("manual account create: account, membership, symbol and opening activity land together", async () => {
    const tokenId = await tokensOf(USER, NAMER).create({ symbol: "BTC" }, []);

    const acc = await manualOf(USER).createAccount(
      { connectorId: "manual", label: "cash", creds: null },
      {
        declare: [{ id: tokenId, symbol: "XBT" }],
        activities: [{ tokenId, kind: "set", amount: 2, price: 5, occurredAt: 1 }],
      },
    );

    expect(await db.select({ id: accounts.id, label: accounts.label }).from(accounts)).toEqual([
      { id: acc.id, label: "cash" },
    ]);
    expect((await db.select().from(portfolioAccounts)).map((r) => r.accountId)).toEqual([acc.id]);
    expect(
      (await db.select().from(manualActivity)).map((r) => [r.accountId, r.amount, r.price]),
    ).toEqual([[acc.id, 2, 5]]);
    expect((await db.select().from(tokens).where(eq(tokens.id, tokenId)))[0].symbol).toBe("XBT");
  });

  it("move to a new portfolio: an account that isn't the caller's creates no portfolio", async () => {
    await portfoliosOf(USER).ensureDefault();
    const before = await count("portfolios");

    await expect(portfoliosOf(USER).createWithAccount("missing", "Trading")).rejects.toThrow(
      "account not found: missing",
    );

    expect(await count("portfolios")).toBe(before);
  });

  it("move to a new portfolio: the portfolio is created with the account as its member", async () => {
    const acc = await accountsOf(USER).create({ connectorId: "manual", label: "a", creds: null });

    const created = await portfoliosOf(USER).createWithAccount(acc.id, " Trading ");

    expect(created.name).toBe("Trading");
    expect(await db.select().from(portfolioAccounts)).toEqual([
      { portfolioId: created.id, accountId: acc.id },
    ]);
  });

  it("account create in someone else's portfolio fails and writes nothing", async () => {
    await db
      .insert(user)
      .values({
        id: OTHER,
        name: OTHER,
        email: `${OTHER}@example.com`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    const theirs = await portfoliosOf(OTHER).ensureDefault();
    const before = await count("accounts");

    await expect(
      accountsOf(USER).create({
        connectorId: "manual",
        label: "a",
        creds: null,
        portfolioId: theirs.id,
      }),
    ).rejects.toThrow(`portfolio not found: ${theirs.id}`);

    expect(await count("accounts")).toBe(before);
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

describe("ops grouped in one transaction land whole or not at all", () => {
  const asUser = <A, E>(effect: Effect.Effect<A, E, Database | DbRequest>) =>
    effect.pipe(
      Effect.provide(Database.layer),
      provideCurrentUser(USER),
      provideDbClient(connection),
    );

  // Ops that open their own transaction (account create, snapshot write) and single statements alike.
  const createThenWrite = Effect.gen(function* () {
    const db = yield* Database;
    const acc = yield* db.accounts.create({ connectorId: "manual", label: "a", creds: null });
    yield* db.snapshots.write(acc.id, { takenAt: 3_600_000, totalUsd: 1, balances: [] });
    yield* db.settings.update({ hideBalances: true });
  });

  it("a typed failure after several ops: none of them is stored, and the caller gets the failure", async () => {
    const before = await version();

    const exit = await Effect.runPromiseExit(
      asUser(
        inOneTransaction(
          Effect.andThen(createThenWrite, Effect.fail(new NotFound({ entity: "x", id: "y" }))),
        ),
      ),
    );

    expect(Exit.findErrorOption(exit)).toMatchObject({
      value: { _tag: "db/NotFound" },
    });
    expect(await count("accounts")).toBe(0);
    expect(await count("snapshots")).toBe(0);
    expect(await count("user_settings")).toBe(0);
    expect(await version()).toBe(before);
  });

  it("interrupted part-way: nothing it wrote is stored", async () => {
    const stop = new AbortController();
    const exit = await Effect.runPromiseExit(
      asUser(
        inOneTransaction(
          createThenWrite.pipe(
            Effect.tap(() => Effect.sync(() => stop.abort())),
            Effect.andThen(Effect.never),
          ),
        ),
      ),
      { signal: stop.signal },
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    // On PGlite this read queues behind the transaction, so it also checks the transaction ended.
    expect(await count("accounts")).toBe(0);
    expect(await count("user_settings")).toBe(0);
  });

  it("success: every op's writes are stored", async () => {
    await Effect.runPromise(asUser(inOneTransaction(createThenWrite)));

    expect(await count("accounts")).toBe(1);
    expect(await count("snapshots")).toBe(1);
    expect(await count("user_settings")).toBe(1);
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

  it("a double-submitted portfolio or tag name: one row, and the other call gets the typed name-taken failure", async () => {
    const pf = await portfoliosOf(USER).create({ name: "Base" });
    const twice = <A, E>(effect: Effect.Effect<A, E, Database | DbRequest>) =>
      Effect.runPromise(
        Effect.all([Effect.exit(effect), Effect.exit(effect)], { concurrency: "unbounded" }).pipe(
          Effect.provide(Database.layer),
          provideCurrentUser(USER),
          provideDbClient(connection),
        ),
      );
    const outcome = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string => {
      if (Exit.isSuccess(exit)) return "ok";
      const failure = Cause.findErrorOption(exit.cause);
      return Option.isSome(failure) ? failure.value._tag : "defect";
    };

    const created = await twice(
      Effect.flatMap(Database, (d) => d.portfolios.create({ name: "Twice" })),
    );
    const tagged = await twice(
      Effect.flatMap(Database, (d) => d.tags.create({ portfolioId: pf.id, name: "Twice" })),
    );

    expect(created.map(outcome).sort()).toEqual(["db/InvalidInput", "ok"]);
    expect(tagged.map(outcome).sort()).toEqual(["db/InvalidInput", "ok"]);
  });
});
