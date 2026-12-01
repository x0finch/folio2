import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createDataVersionTriggers,
  dataVersionFunctions,
  dataVersionTriggers,
  STATEMENT_BREAK,
} from "../../scripts/pg-data-version-triggers";
import { MIGRATIONS_FOLDER } from "../../src/pg/migrations-folder";
import {
  accounts,
  portfolioAccounts,
  portfolios,
  tokens,
  userDataVersion,
} from "../../src/pg/schema";
import { user } from "../../src/pg/schema/auth";
import { db, rows } from "./harness";

// The data-version triggers are hand-appended to a migration (drizzle-kit ignores them), so two things can drift: the migration from the generator, and the generator from what the tests believe a bump is. Both are pinned here; `data-version.test.ts` covers which tables have triggers and what the ops do to the version.

const USER = "dv-trigger-user";

interface LiveTrigger {
  name: string;
  definition: string;
}

const liveTriggers = (): Promise<LiveTrigger[]> =>
  rows(sql`
    select t.tgname as name, pg_get_triggerdef(t.oid) as definition
    from pg_trigger t where not t.tgisinternal order by t.tgname`);

const liveFunctions = (): Promise<{ name: string; body: string }[]> =>
  rows(sql`
    select p.proname as name, p.prosrc as body
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' order by p.proname`);

const version = async (): Promise<number> =>
  (await db.select().from(userDataVersion).where(eq(userDataVersion.userId, USER)))[0]?.version ??
  0;

const bumpOf = async (write: () => PromiseLike<unknown>): Promise<number> => {
  const before = await version();
  await write();
  return (await version()) - before;
};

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

describe("generator vs migration vs database", () => {
  it("a migration carries the generator's block verbatim", () => {
    const migrations = readdirSync(MIGRATIONS_FOLDER)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => readFileSync(join(MIGRATIONS_FOLDER, f), "utf8"));
    const block = createDataVersionTriggers().join(STATEMENT_BREAK);
    expect(migrations.some((m) => m.includes(block))).toBe(true);
  });

  it("the function bodies in the database are the generated ones", async () => {
    const generated = dataVersionFunctions()
      .map((fn) => {
        const [, name, body] = /FUNCTION "(\w+)"\(\)[^$]*\$\$([\s\S]*)\$\$;$/.exec(fn) ?? [];
        return { name, body };
      })
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(generated.every((g) => g.name && g.body)).toBe(true);
    expect(await liveFunctions()).toEqual(generated);
  });

  it("re-running the generated block changes nothing: same triggers, same definitions", async () => {
    const before = await liveTriggers();
    expect(before.map((t) => t.name)).toEqual(
      dataVersionTriggers()
        .map((t) => t.name)
        .sort(),
    );
    for (const statement of createDataVersionTriggers()) await rows(sql.raw(statement));
    expect(await liveTriggers()).toEqual(before);
  });
});

// Straight on the tables, without the ops: these are the semantics the PL/pgSQL has to keep.
describe("trigger semantics", () => {
  const insertAccount = (id: string) =>
    db
      .insert(accounts)
      .values({ id, userId: USER, connectorId: "manual", label: id, createdAt: 0 });
  const insertPortfolio = (id: string) =>
    db.insert(portfolios).values({ id, userId: USER, name: id, createdAt: 0 });

  it("the first bump creates the row at 1, later ones add 1", async () => {
    expect(await bumpOf(() => insertAccount("a1"))).toBe(1);
    expect(await version()).toBe(1);
    expect(await bumpOf(() => insertAccount("a2"))).toBe(1);
  });

  it("fires per row: one statement touching three rows bumps three times, touching none bumps none", async () => {
    await insertAccount("a1");
    await insertAccount("a2");
    await insertAccount("a3");
    expect(
      await bumpOf(() => db.update(accounts).set({ label: "x" }).where(eq(accounts.userId, USER))),
    ).toBe(3);
    expect(
      await bumpOf(() => db.update(accounts).set({ label: "y" }).where(eq(accounts.id, "nope"))),
    ).toBe(0);
  });

  it("a table without user_id bumps its parent's owner, on insert, update and delete", async () => {
    await insertAccount("a1");
    await insertPortfolio("p1");
    await insertPortfolio("p2");
    const link = { portfolioId: "p1", accountId: "a1" };
    expect(await bumpOf(() => db.insert(portfolioAccounts).values(link))).toBe(1);
    expect(
      await bumpOf(() =>
        db
          .update(portfolioAccounts)
          .set({ portfolioId: "p2" })
          .where(eq(portfolioAccounts.accountId, "a1")),
      ),
    ).toBe(1);
    expect(await bumpOf(() => db.delete(portfolioAccounts))).toBe(1);
  });

  it("a skipped ON CONFLICT insert doesn't bump; an upsert that updates does", async () => {
    await insertAccount("a1");
    expect(await bumpOf(() => insertAccount("a1").onConflictDoNothing())).toBe(0);
    expect(
      await bumpOf(() =>
        insertAccount("a1").onConflictDoUpdate({ target: accounts.id, set: { label: "again" } }),
      ),
    ).toBe(1);
  });

  it("tokens: only a real change of symbol / name / self_price bumps, NULL to a value included", async () => {
    await db
      .insert(tokens)
      .values({ id: "t1", userId: USER, symbol: "BTC", name: "Bitcoin", infoExpiresAt: 0 });
    const set = (values: Partial<typeof tokens.$inferInsert>) => () =>
      db.update(tokens).set(values).where(eq(tokens.id, "t1"));
    expect(await bumpOf(set({ symbol: "BTC", name: "Bitcoin" }))).toBe(0);
    expect(await bumpOf(set({ selfPrice: 1 }))).toBe(1);
    expect(await bumpOf(set({ selfPrice: 1 }))).toBe(0);
    expect(await bumpOf(set({ selfPrice: null }))).toBe(1);
    expect(await bumpOf(set({ name: "bitcoin" }))).toBe(1);
    expect(await bumpOf(set({ unitPrice: 5, logo: "l", infoExpiresAt: 9 }))).toBe(0);
    // Inserting or deleting a token row is reference data arriving or leaving, not an edit.
    expect(await bumpOf(() => db.delete(tokens).where(eq(tokens.id, "t1")))).toBe(0);
  });

  it("deleting an account bumps for the account and its membership, not for rows whose parent is already gone", async () => {
    await insertAccount("a1");
    await insertPortfolio("p1");
    await db.insert(portfolioAccounts).values({ portfolioId: "p1", accountId: "a1" });
    await rows(
      sql`insert into snapshots (id, account_id, taken_at, total_usd) values ('s1', 'a1', 1, 1), ('s2', 'a1', 2, 1)`,
    );
    // account (own row) + membership (its parent, the portfolio, still exists); the two snapshots find no account to ask.
    expect(await bumpOf(() => db.delete(accounts).where(eq(accounts.id, "a1")))).toBe(2);
  });

  it("deleting the user cascades through every triggered table without re-creating the version row", async () => {
    await insertAccount("a1");
    await insertPortfolio("p1");
    await db.insert(portfolioAccounts).values({ portfolioId: "p1", accountId: "a1" });
    await rows(
      sql`insert into snapshots (id, account_id, taken_at, total_usd) values ('s1', 'a1', 1, 1)`,
    );
    expect(await version()).toBeGreaterThan(0);

    await db.delete(user).where(eq(user.id, USER));

    expect(await db.select().from(userDataVersion).where(eq(userDataVersion.userId, USER))).toEqual(
      [],
    );
    expect(await db.select().from(accounts).where(eq(accounts.userId, USER))).toEqual([]);
  });

  it("a rolled-back transaction rolls its bumps back too", async () => {
    await insertAccount("a1");
    const before = await version();
    await expect(
      db.transaction(async (tx) => {
        await tx.update(accounts).set({ label: "x" }).where(eq(accounts.id, "a1"));
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await version()).toBe(before);
  });
});
