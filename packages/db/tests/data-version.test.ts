import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createDataVersionTriggers,
  dataVersionFunctions,
  dataVersionTriggers,
  STATEMENT_BREAK,
} from "../scripts/data-version-triggers";
import { MIGRATIONS_FOLDER } from "../src/migrations-folder";
import * as schema from "../src/schema";
import {
  accounts as accountsTable,
  portfolioAccounts,
  portfolios as portfoliosTable,
  tokens as tokensTable,
  userDataVersion,
} from "../src/schema";
import { user } from "../src/schema/auth";
import { TABLE_BACKUP, TABLES } from "../src/schema/tables";
import { db, forDomain, forOracle, resetUser, rows } from "./harness";

// Data version: bumps by 1 whenever user-visible data changes, so the browser knows whether to refetch. The migration's triggers bump it, not the ops; so two things are tested: coverage (every schema table is in the registry, and by the catalog every owner-bearing table is classified as owned) and behaviour (main write ops bump once, reads don't, no cross-user leakage, user deletion isn't blocked).

const dataVersion = forDomain((db) => db.dataVersion);
const accounts = forDomain((db) => db.accounts);
const snapshots = forDomain((db) => db.snapshots);
const tags = forDomain((db) => db.tags);
const tabPins = forDomain((db) => db.tabPins);
const portfolios = forDomain((db) => db.portfolios);
const settings = forDomain((db) => db.settings);
const manual = forDomain((db) => db.manual);
const tokensOf = forOracle((db) => db.tokens);
const pricesOf = forOracle((db) => db.tokenPrices);

const USER_A = "dv-user-a";
const USER_B = "dv-user-b";
const NAMER = "coingecko";

beforeEach(async () => {
  await resetUser(USER_A);
  await resetUser(USER_B);
});

// Runs a write and returns how much the version rose.
async function bumpOf(userId: string, write: () => Promise<unknown>): Promise<number> {
  const before = await dataVersion(userId).get();
  await write();
  return (await dataVersion(userId).get()) - before;
}

const manualAccount = (userId: string) =>
  accounts(userId).create({ connectorId: "manual", label: "M", creds: "{}" });

describe("coverage (catalog)", () => {
  const classes = Object.entries(TABLES);
  // Tables with triggers and which events: the registry decides "what counts as a user-visible write".
  const COVERED = Object.fromEntries(
    classes.flatMap(([table, c]) =>
      c.kind === "own" || c.kind === "via" ? [[table, c.events]] : [],
    ),
  );
  const EXEMPT = new Set(classes.flatMap(([table, c]) => (c.kind === "exempt" ? [table] : [])));
  const OWNER_COLUMNS = ["user_id", "account_id", "portfolio_id", "snapshot_id", "tag_id"];

  it("every table in the schema is classified in the registry, and nothing else is", () => {
    const schemaTables = Object.values(schema)
      .filter((v) => is(v, PgTable))
      .map((t) => getTableName(t))
      .sort();
    expect(schemaTables).toContain("accounts"); // the probe itself isn't broken
    expect(Object.keys(TABLES).sort()).toEqual(schemaTables);
  });

  it("the triggers are exactly the COVERED set", async () => {
    // One row per trigger event; foreign keys are internal triggers and don't show here.
    const live = await rows<{ trigger_name: string; table: string; event: string }>(
      sql`select trigger_name, event_object_table as "table", lower(event_manipulation) as event
          from information_schema.triggers where trigger_schema = 'public'`,
    );
    const expected = Object.entries(COVERED)
      .flatMap(([table, events]) => events.map((e) => `${table}_data_version_${e}`))
      .sort();
    expect(live.map((r) => r.trigger_name).sort()).toEqual(expected);
    // The name says what the trigger is attached to and fires on.
    expect(live.filter((r) => r.trigger_name !== `${r.table}_data_version_${r.event}`)).toEqual([]);
  });

  it("every owner-bearing table has a decision: a trigger, or the exemption list", async () => {
    const owned = (
      await rows<{ table_name: string }>(
        sql`select distinct table_name from information_schema.columns
            where table_schema = 'public' and column_name in (${sql.join(
              OWNER_COLUMNS.map((c) => sql`${c}`),
              sql`, `,
            )})`,
      )
    ).map((r) => r.table_name);
    expect(owned).toContain("accounts"); // the probe itself isn't broken
    expect(owned.filter((t) => !(t in COVERED) && !EXEMPT.has(t))).toEqual([]);
  });
});

describe("behaviour", () => {
  it("account create / rename / archive / change creds / delete each bump", async () => {
    let acc: { id: string } | undefined;
    expect(
      await bumpOf(USER_A, async () => {
        acc = await manualAccount(USER_A);
      }),
    ).toBeGreaterThan(0);
    const id = acc!.id;
    expect(await bumpOf(USER_A, () => accounts(USER_A).rename(id, "N"))).toBe(1);
    expect(await bumpOf(USER_A, () => accounts(USER_A).setArchived(id, true))).toBe(1);
    expect(await bumpOf(USER_A, () => accounts(USER_A).setCredentials(id, "{}"))).toBe(1);
    expect(await bumpOf(USER_A, () => accounts(USER_A).remove(id))).toBeGreaterThan(0);
  });

  it("a sync issue bumps when it changes, so rows show it; the same outcome again doesn't", async () => {
    const { id } = await accounts(USER_A).create({
      connectorId: "binance",
      label: "B",
      creds: null,
    });
    const issue = { at: 1, failure: { tier: "unavailable" as const, upstream: "Binance" } };
    expect(await bumpOf(USER_A, () => accounts(USER_A).recordSyncIssue(id, issue))).toBe(1);
    expect(await bumpOf(USER_A, () => accounts(USER_A).recordSyncIssue(id, issue))).toBe(0);
    expect(await bumpOf(USER_A, () => accounts(USER_A).recordSyncIssue(id, null))).toBe(1);
    expect(await bumpOf(USER_A, () => accounts(USER_A).recordSyncIssue(id, null))).toBe(0);
  });

  it("writing a snapshot bumps once regardless of balance rows (balance rows have no trigger)", async () => {
    const acc = await manualAccount(USER_A);
    const tokenId = await tokensOf(USER_A, NAMER).create({ symbol: "BTC" }, []);
    const balance = { amount: 1, usdValue: 1, kind: "spot" as const, tokenId };
    expect(
      await bumpOf(USER_A, () =>
        snapshots(USER_A).write(acc.id, {
          takenAt: 10_000,
          totalUsd: 3,
          balances: [balance, balance, balance],
        }),
      ),
    ).toBe(1);
  });

  it("tags / tabs / portfolios / settings / manual activity each bump", async () => {
    const acc = await manualAccount(USER_A);
    const [portfolio] = await portfolios(USER_A).list();
    let tagId = "";
    expect(
      await bumpOf(USER_A, async () => {
        tagId = (await tags(USER_A).create({ portfolioId: portfolio!.id, name: "t" })).id;
      }),
    ).toBe(1);
    expect(await bumpOf(USER_A, () => tags(USER_A).attach(acc.id, tagId))).toBe(1);
    expect(await bumpOf(USER_A, () => tabPins(USER_A).create({ kind: "tag", tagId }))).toBe(1);
    expect(await bumpOf(USER_A, () => portfolios(USER_A).create({ name: "p2" }))).toBe(1);
    expect(await bumpOf(USER_A, () => settings(USER_A).update({ hideBalances: true }))).toBe(1);

    const tokenId = await tokensOf(USER_A, NAMER).create({ symbol: "BTC" }, []);
    expect(
      await bumpOf(USER_A, () =>
        manual(USER_A).recordActivity(acc.id, tokenId, { kind: "set", amount: 1, occurredAt: 1 }),
      ),
    ).toBe(1);
  });

  it("token rows: a rename bumps; rewriting the same value / price refresh doesn't", async () => {
    const tokenId = await tokensOf(USER_A, NAMER).create({ symbol: "BTC" }, []);
    const rename = () =>
      db.update(tokensTable).set({ symbol: "XBT" }).where(eq(tokensTable.id, tokenId));
    expect(await bumpOf(USER_A, rename)).toBe(1);
    expect(await bumpOf(USER_A, rename)).toBe(0);
    expect(
      await bumpOf(USER_A, () =>
        pricesOf(USER_A, NAMER).put([{ tokenId, unitPrice: 42, asOf: 1 }], 60_000),
      ),
    ).toBe(0);
  });

  it("reads don't bump; one user's writes don't bump another's", async () => {
    await manualAccount(USER_A);
    expect(await bumpOf(USER_A, () => accounts(USER_A).list())).toBe(0);
    expect(await dataVersion(USER_B).get()).toBe(0);
  });
});

// Every table a user owns says whether a backup carries it; the type already demands it, this pins the data.
describe("backup classification", () => {
  it("covers exactly the owned tables", () => {
    const owned = Object.entries(TABLES)
      .filter(([, c]) => c.kind !== "unowned")
      .map(([table]) => table)
      .sort();
    expect(Object.keys(TABLE_BACKUP).sort()).toEqual(owned);
  });

  it("every exclusion says why", () => {
    for (const c of Object.values(TABLE_BACKUP)) {
      if ("excluded" in c) expect(c.excluded.length).toBeGreaterThan(0);
    }
  });
});

describe("triggers", () => {
  // The data-version triggers are hand-appended to a migration (drizzle-kit ignores them), so two things can drift: the migration from the generator, and the generator from what the tests believe a bump is. Both are pinned here.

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
    where n.nspname = 'public' and p.prorettype = 'trigger'::regtype order by p.proname`);

  const version = async (): Promise<number> =>
    (await db.select().from(userDataVersion).where(eq(userDataVersion.userId, USER)))[0]?.version ??
    0;

  const bumpOf = async (write: () => PromiseLike<unknown>): Promise<number> => {
    const before = await version();
    await write();
    return (await version()) - before;
  };

  beforeEach(() => resetUser(USER));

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
        .insert(accountsTable)
        .values({ id, userId: USER, connectorId: "manual", label: id, createdAt: 0 });
    const insertPortfolio = (id: string) =>
      db.insert(portfoliosTable).values({ id, userId: USER, name: id, createdAt: 0 });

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
        await bumpOf(() =>
          db.update(accountsTable).set({ label: "x" }).where(eq(accountsTable.userId, USER)),
        ),
      ).toBe(3);
      expect(
        await bumpOf(() =>
          db.update(accountsTable).set({ label: "y" }).where(eq(accountsTable.id, "nope")),
        ),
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
      expect(
        await bumpOf(() =>
          db.delete(portfolioAccounts).where(eq(portfolioAccounts.accountId, "a1")),
        ),
      ).toBe(1);
    });

    it("a skipped ON CONFLICT insert doesn't bump; an upsert that updates does", async () => {
      await insertAccount("a1");
      expect(await bumpOf(() => insertAccount("a1").onConflictDoNothing())).toBe(0);
      expect(
        await bumpOf(() =>
          insertAccount("a1").onConflictDoUpdate({
            target: accountsTable.id,
            set: { label: "again" },
          }),
        ),
      ).toBe(1);
    });

    it("tokens: only a real change of symbol / name / self_price bumps, NULL to a value included", async () => {
      await db
        .insert(tokensTable)
        .values({ id: "t1", userId: USER, symbol: "BTC", name: "Bitcoin", infoExpiresAt: 0 });
      const set = (values: Partial<typeof tokensTable.$inferInsert>) => () =>
        db.update(tokensTable).set(values).where(eq(tokensTable.id, "t1"));
      expect(await bumpOf(set({ symbol: "BTC", name: "Bitcoin" }))).toBe(0);
      expect(await bumpOf(set({ selfPrice: 1 }))).toBe(1);
      expect(await bumpOf(set({ selfPrice: 1 }))).toBe(0);
      expect(await bumpOf(set({ selfPrice: null }))).toBe(1);
      expect(await bumpOf(set({ name: "bitcoin" }))).toBe(1);
      expect(await bumpOf(set({ unitPrice: 5, logo: "l", infoExpiresAt: 9 }))).toBe(0);
      // Inserting or deleting a token row is reference data arriving or leaving, not an edit.
      expect(await bumpOf(() => db.delete(tokensTable).where(eq(tokensTable.id, "t1")))).toBe(0);
    });

    it("deleting an account bumps for the account and its membership, not for rows whose parent is already gone", async () => {
      await insertAccount("a1");
      await insertPortfolio("p1");
      await db.insert(portfolioAccounts).values({ portfolioId: "p1", accountId: "a1" });
      await rows(
        sql`insert into snapshots (id, account_id, taken_at, total_usd) values ('s1', 'a1', 1, 1), ('s2', 'a1', 2, 1)`,
      );
      // account (own row) + membership (its parent, the portfolio, still exists); the two snapshots find no account to ask.
      expect(await bumpOf(() => db.delete(accountsTable).where(eq(accountsTable.id, "a1")))).toBe(
        2,
      );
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

      expect(
        await db.select().from(userDataVersion).where(eq(userDataVersion.userId, USER)),
      ).toEqual([]);
      expect(await db.select().from(accountsTable).where(eq(accountsTable.userId, USER))).toEqual(
        [],
      );
    });
  });
});
