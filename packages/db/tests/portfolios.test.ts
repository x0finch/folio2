import { sql } from "drizzle-orm";
import { Cause, Effect, Exit, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { provideDbClient } from "../src/client";
import { provideCurrentUser } from "../src/current-user";
import { Database } from "../src/database";
import { InvalidInput } from "../src/errors";
import { tags as tagsTable } from "../src/schema";
import { connection, db, forDomain, rejection, resetUser, rows } from "./harness";

const transferOf = forDomain((db) => db.transfer);

const accounts = forDomain((db) => db.accounts);
const portfolios = forDomain((db) => db.portfolios);

// Runs on a real database: unique constraints, partial indexes, cascades and transactions all take effect. Storage isn't isolated per test, so beforeEach resets the two users every group here uses (cascade clears portfolios, tags, pins).

const USER_A = "user-a";
const USER_B = "user-b";

beforeEach(async () => {
  await resetUser(USER_A);
  await resetUser(USER_B);
});

describe("ensureDefaultPortfolio", () => {
  it("find-or-create: repeated calls for one user return the same row (idempotent)", async () => {
    const p1 = await portfolios(USER_A).ensureDefault();
    const p2 = await portfolios(USER_A).ensureDefault();
    expect(p2.id).toBe(p1.id);
    expect(p1.isDefault).toBe(true);
    expect(await portfolios(USER_A).list()).toHaveLength(1);
  });

  it("name = `<username>'s`", async () => {
    await resetUser(USER_A, "Alice");
    const p = await portfolios(USER_A).ensureDefault();
    expect(p.name).toBe("Alice's");
  });

  it("an empty username falls back to `My Portfolio`", async () => {
    await resetUser(USER_A, "");
    const p = await portfolios(USER_A).ensureDefault();
    expect(p.name).toBe("My Portfolio");
  });

  it("partial unique index: one user can have only one default Portfolio", async () => {
    const p = await portfolios(USER_A).ensureDefault();
    // Manually inserting a second default hits portfolios_user_default_uidx.
    expect(
      await rejection(
        rows(
          sql`insert into portfolios (id, user_id, name, is_default, sort_order, created_at) values ('dup-pf', ${USER_A}, 'Dup', true, 0, 0)`,
        ),
      ),
    ).toContain("portfolios_user_default_uidx");
    expect(p.isDefault).toBe(true);
  });
});

describe("account to portfolio membership (exactly one row per account)", () => {
  it("createAccount puts the new account in the default Portfolio", async () => {
    const acc = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    const pf = await portfolios(USER_A).ensureDefault();
    const memberships = await portfolios(USER_A).listMemberships();
    expect(memberships).toEqual([{ accountId: acc.id, portfolioId: pf.id }]);
  });

  it("accounts.listWithPortfolio: one query gives account + membership (no membership row gives null, own accounts only)", async () => {
    const acc = await accounts(USER_A).create({ connectorId: "manual", label: "A", creds: "x" });
    const loose = await accounts(USER_A).create({ connectorId: "manual", label: "L", creds: "x" });
    await accounts(USER_B).create({ connectorId: "manual", label: "B", creds: "x" });
    const pf = await portfolios(USER_A).ensureDefault();
    await rows(sql`delete from portfolio_accounts where account_id = ${loose.id}`);

    const listed = await accounts(USER_A).listWithPortfolio();
    expect(listed.map((r) => [r.id, r.portfolioId]).sort()).toEqual(
      [
        [acc.id, pf.id],
        [loose.id, null],
      ].sort(),
    );
    // Safe columns: no creds.
    expect(listed.every((r) => !("creds" in r))).toBe(true);
  });

  it("importAccount (new branch) also joins the default Portfolio", async () => {
    const { id, created } = await transferOf(USER_A).importAccount({
      connectorId: "manual",
      label: "Imported",
      creds: "x",
    });
    expect(created).toBe(true);
    const pf = await portfolios(USER_A).ensureDefault();
    expect(await portfolios(USER_A).listMemberships()).toEqual([
      { accountId: id, portfolioId: pf.id },
    ]);
  });

  it("importAccount (existing match) doesn't insert membership again", async () => {
    const first = await transferOf(USER_A).importAccount({
      connectorId: "manual",
      label: "Dup",
      creds: "x",
    });
    const second = await transferOf(USER_A).importAccount({
      connectorId: "manual",
      label: "Dup",
      creds: "x",
    });
    expect(second.id).toBe(first.id);
    expect(await portfolios(USER_A).listMemberships()).toHaveLength(1);
  });

  it("deleting an account clears its membership row via cascade", async () => {
    const acc = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    expect(await portfolios(USER_A).listMemberships()).toHaveLength(1);
    await accounts(USER_A).remove(acc.id);
    expect(await portfolios(USER_A).listMemberships()).toHaveLength(0);
    expect(await accounts(USER_A).list()).toHaveLength(0);
  });

  it("one-to-one lock: an account can't belong to two Portfolios", async () => {
    const acc = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    // Manually inserting another membership (different portfolio_id) hits portfolio_accounts_account_uidx.
    const other = await portfolios(USER_A).create({ name: "Other" });
    expect(
      await rejection(
        rows(
          sql`insert into portfolio_accounts (portfolio_id, account_id) values (${other.id}, ${acc.id})`,
        ),
      ),
    ).toContain("portfolio_accounts_account_uidx");
  });
});

describe("createPortfolio / assignAccountToPortfolio", () => {
  it("createPortfolio makes a named non-default Portfolio; the list is in creation order (default not pinned first)", async () => {
    const def = await portfolios(USER_A).ensureDefault(); // create the default first
    const watch = await portfolios(USER_A).create({ name: "Watch" });
    expect(watch.isDefault).toBe(false);
    const all = await portfolios(USER_A).list();
    expect(all).toHaveLength(2);
    expect(all.map((p) => p.id)).toEqual([def.id, watch.id]); // creation order: default was created first, so it's first (not because it's default)
    expect(all.filter((p) => p.isDefault)).toHaveLength(1); // still exactly one default
  });

  it("assignAccountToPortfolio changes membership one-to-one (replaces the old row, doesn't stack)", async () => {
    const acc = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    const watch = await portfolios(USER_A).create({ name: "Watch" });
    await portfolios(USER_A).assignAccount(acc.id, watch.id);
    const memberships = await portfolios(USER_A).listMemberships();
    expect(memberships).toEqual([{ accountId: acc.id, portfolioId: watch.id }]); // still exactly one row, pointing at Watch
  });

  it("assignAccountToPortfolio rejects foreign ownership (another user's account / Portfolio)", async () => {
    const accA = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    const pfB = await portfolios(USER_B).create({ name: "B's" });
    // Moving A's account into B's Portfolio is rejected.
    await expect(portfolios(USER_A).assignAccount(accA.id, pfB.id)).rejects.toThrow();
    // B moving A's account is rejected (account owner assertion).
    await expect(portfolios(USER_B).assignAccount(accA.id, pfB.id)).rejects.toThrow();
  });
});

describe("management: rename / setDefault / delete", () => {
  it("renamePortfolio renames (including the default)", async () => {
    const def = await portfolios(USER_A).ensureDefault();
    await portfolios(USER_A).rename(def.id, "Renamed");
    const all = await portfolios(USER_A).list();
    expect(all[0]!.name).toBe("Renamed");
  });

  it("setDefaultPortfolio switches the default: exactly one default, the old one demoted", async () => {
    const old = await portfolios(USER_A).ensureDefault();
    const watch = await portfolios(USER_A).create({ name: "Watch" });
    await portfolios(USER_A).setDefault(watch.id);
    const all = await portfolios(USER_A).list();
    expect(all.filter((p) => p.isDefault)).toHaveLength(1);
    expect(all.find((p) => p.id === watch.id)!.isDefault).toBe(true);
    expect(all.find((p) => p.id === old.id)!.isDefault).toBe(false);
  });

  it("deletePortfolio refuses to delete the default", async () => {
    const def = await portfolios(USER_A).ensureDefault();
    // A typed failure, not a defect: a stale page can send this request.
    await expect(portfolios(USER_A).remove(def.id)).rejects.toThrow(
      /default portfolio cannot be deleted/,
    );
  });

  it("deletePortfolio on a named group: members return to the default, then the row is deleted (accounts untouched)", async () => {
    const def = await portfolios(USER_A).ensureDefault();
    const acc = await accounts(USER_A).create({
      connectorId: "manual",
      label: "A",
      creds: "x",
    });
    const watch = await portfolios(USER_A).create({ name: "Watch" });
    await portfolios(USER_A).assignAccount(acc.id, watch.id);

    await portfolios(USER_A).remove(watch.id);

    // The group is gone, the account remains, membership returns to the default.
    expect(await portfolios(USER_A).list()).toHaveLength(1);
    expect(await accounts(USER_A).list()).toHaveLength(1);
    expect(await portfolios(USER_A).listMemberships()).toEqual([
      { accountId: acc.id, portfolioId: def.id },
    ]);
  });

  it("an empty named group can also be deleted (empty groups persist and are only deleted explicitly)", async () => {
    await portfolios(USER_A).ensureDefault();
    const empty = await portfolios(USER_A).create({ name: "Empty" });
    await portfolios(USER_A).remove(empty.id);
    expect(await portfolios(USER_A).list()).toHaveLength(1);
  });
});

describe("listPortfolios / memberships isolated across users", () => {
  it("listPortfoliosByUser returns only the caller's", async () => {
    await portfolios(USER_A).ensureDefault();
    await portfolios(USER_B).ensureDefault();
    const a = await portfolios(USER_A).list();
    expect(a).toHaveLength(1);
    expect(a[0]!.isDefault).toBe(true);
    expect(await portfolios(USER_B).list()).toHaveLength(1);
  });

  it("memberships don't leak other users' account membership", async () => {
    await accounts(USER_A).create({ connectorId: "manual", label: "A", creds: "x" });
    await accounts(USER_B).create({ connectorId: "manual", label: "B", creds: "x" });
    expect(await portfolios(USER_A).listMemberships()).toHaveLength(1);
    expect(await portfolios(USER_B).listMemberships()).toHaveLength(1);
    const aAccts = new Set((await accounts(USER_A).list()).map((x) => x.id));
    for (const m of await portfolios(USER_A).listMemberships()) {
      expect(aAccts.has(m.accountId)).toBe(true);
    }
  });
});

// Names are unique (same as tags): the index guards concurrency, the domain gives a readable message first.
describe("names unique per user", () => {
  it("a duplicate name is rejected; differing only in case/spaces counts as a duplicate", async () => {
    await portfolios(USER_A).ensureDefault();
    await portfolios(USER_A).create({ name: "Long-term" });
    await expect(portfolios(USER_A).create({ name: "Long-term" })).rejects.toThrow(
      /name already used/,
    );
    // Edge spaces count as the same name, otherwise "Long-term" and "Long-term " look identical on screen yet are two rows.
    await expect(portfolios(USER_A).create({ name: "Long-term " })).rejects.toThrow(
      /name already used/,
    );
    await expect(portfolios(USER_A).create({ name: "Defi" })).resolves.toBeTruthy();
    await expect(portfolios(USER_A).create({ name: "DEFI" })).rejects.toThrow(/name already used/);
  });

  it("uniqueness is per user: another user's same name doesn't block me", async () => {
    await portfolios(USER_A).create({ name: "Long-term" });
    await expect(portfolios(USER_B).create({ name: "Long-term" })).resolves.toBeTruthy();
  });

  it("a rename that collides is rejected; renaming to one's own current name (spaces only) is allowed, trimmed on save", async () => {
    await portfolios(USER_A).ensureDefault();
    const a = await portfolios(USER_A).create({ name: "Long-term" });
    await portfolios(USER_A).create({ name: "Short-term" });
    await expect(portfolios(USER_A).rename(a.id, "Short-term")).rejects.toThrow(
      /name already used/,
    );
    await portfolios(USER_A).rename(a.id, " Long-term ");
    expect((await portfolios(USER_A).list()).map((p) => p.name)).toContain("Long-term");
  });

  it("the default's name being taken still creates it: first app open must not die", async () => {
    // Rare but reachable: a named Portfolio is literally called `<username>'s`, and this user has no default row yet.
    // The default name isn't typed by the user, so there's no "pick another"; it finds a free name itself.
    await portfolios(USER_A).create({ name: `${USER_A}'s` });
    const def = await portfolios(USER_A).ensureDefault();
    expect(def.isDefault).toBe(true);
    expect(def.name).toBe(`${USER_A}'s (2)`);
  });
});

describe("tags", () => {
  const tagsOf = forDomain((db) => db.tags);

  const accounts = forDomain((db) => db.accounts);
  const portfolios = forDomain((db) => db.portfolios);

  // Runs on a real database: the expression unique index, cascades, and clearing tags in the same transaction all take effect.

  async function makeAccount(userId: string, label = "A") {
    return accounts(userId).create({ connectorId: "manual", label, creds: "x" });
  }

  describe("createTag / list", () => {
    it("creates a Tag under the given Portfolio, name trimmed on save", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "  Long  " });
      expect(tag.name).toBe("Long");
      expect(tag.portfolioId).toBe(pf.id);
      expect(await tagsOf(USER_A).listByPortfolio(pf.id)).toHaveLength(1);
      expect(await tagsOf(USER_A).list()).toHaveLength(1);
    });

    it("an empty (or whitespace-only) name is rejected", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      await expect(tagsOf(USER_A).create({ portfolioId: pf.id, name: "   " })).rejects.toThrow();
    });

    it("creating a Tag in another user's Portfolio is rejected (assertPortfolioOwned)", async () => {
      const pfB = await portfolios(USER_B).create({ name: "B's" });
      await expect(tagsOf(USER_A).create({ portfolioId: pfB.id, name: "x" })).rejects.toThrow();
    });
  });

  // Name collisions and attaching to another Portfolio's tag are typed failures, not defects, so these assert the readable message, not just "threw something".
  describe("names unique within a Portfolio (ignoring case/spaces)", () => {
    it("a duplicate name (after trim) is rejected", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await expect(tagsOf(USER_A).create({ portfolioId: pf.id, name: " Long " })).rejects.toThrow(
        /name already used/,
      );
    });

    it("a case-only difference also counts as a duplicate", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Defi" });
      await expect(tagsOf(USER_A).create({ portfolioId: pf.id, name: "DEFI" })).rejects.toThrow(
        /name already used/,
      );
    });

    it("the same name across Portfolios is allowed", async () => {
      const def = await portfolios(USER_A).ensureDefault();
      const watch = await portfolios(USER_A).create({ name: "Watch" });
      await tagsOf(USER_A).create({ portfolioId: def.id, name: "Long" });
      await tagsOf(USER_A).create({ portfolioId: watch.id, name: "Long" });
      expect(await tagsOf(USER_A).list()).toHaveLength(2);
    });

    it("the expression unique index is the backstop: inserting a case variant directly hits tags_user_portfolio_name_uidx", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      await tagsOf(USER_A).create({ portfolioId: pf.id, name: "abc" });
      expect(
        await rejection(
          db.insert(tagsTable).values({
            id: "dup-tag",
            userId: USER_A,
            portfolioId: pf.id,
            name: "ABC",
            sortOrder: 0,
            createdAt: 0,
          }),
        ),
      ).toContain("tags_user_portfolio_name_uidx");
    });
  });

  describe("renameTag", () => {
    it("rename succeeds; renaming to an existing alias in the same Portfolio is rejected", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const a = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Short" });
      await tagsOf(USER_A).rename(a.id, "Mid");
      expect((await tagsOf(USER_A).list()).map((t) => t.name).sort()).toEqual(["Mid", "Short"]);
      await expect(tagsOf(USER_A).rename(a.id, "Short")).rejects.toThrow(/name already used/);
    });

    it("renaming to one's own current name (case change only) is allowed (self excluded)", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const a = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "defi" });
      await tagsOf(USER_A).rename(a.id, "DeFi");
      expect((await tagsOf(USER_A).list())[0]!.name).toBe("DeFi");
    });
  });

  describe("attach / detach", () => {
    it("attach / detach; attach is idempotent", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A);
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await tagsOf(USER_A).attach(acc.id, tag.id);
      await tagsOf(USER_A).attach(acc.id, tag.id); // idempotent
      expect(await tagsOf(USER_A).listAccountLinks()).toEqual([
        { accountId: acc.id, tagId: tag.id },
      ]);
      await tagsOf(USER_A).detach(acc.id, tag.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(0);
    });

    it("attaching a Tag from a different Portfolio than the account's is rejected", async () => {
      await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A); // lands in the default Portfolio
      const watch = await portfolios(USER_A).create({ name: "Watch" });
      const tag = await tagsOf(USER_A).create({ portfolioId: watch.id, name: "Long" });
      await expect(tagsOf(USER_A).attach(acc.id, tag.id)).rejects.toThrow(/different portfolios/);
    });

    it("foreign ownership: touching another user's account / Tag is rejected", async () => {
      const pfA = await portfolios(USER_A).ensureDefault();
      const accA = await makeAccount(USER_A);
      const tagA = await tagsOf(USER_A).create({ portfolioId: pfA.id, name: "Long" });
      await expect(tagsOf(USER_B).attach(accA.id, tagA.id)).rejects.toThrow();
    });
  });

  describe("cascade / move clearing", () => {
    it("deleting a Tag clears its account_tags rows via cascade", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A);
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await tagsOf(USER_A).attach(acc.id, tag.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(1);
      await tagsOf(USER_A).remove(tag.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(0);
      expect(await tagsOf(USER_A).list()).toHaveLength(0);
    });

    it("deleting an account clears its account_tags rows via cascade", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A);
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await tagsOf(USER_A).attach(acc.id, tag.id);
      await accounts(USER_A).remove(acc.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(0);
      expect(await tagsOf(USER_A).list()).toHaveLength(1); // the Tag itself remains
    });

    it("moving an account to another Portfolio clears its Tags", async () => {
      const def = await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A);
      const tag = await tagsOf(USER_A).create({ portfolioId: def.id, name: "Long" });
      await tagsOf(USER_A).attach(acc.id, tag.id);
      const watch = await portfolios(USER_A).create({ name: "Watch" });
      await portfolios(USER_A).assignAccount(acc.id, watch.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(0); // cleared by the move
      expect(await tagsOf(USER_A).list()).toHaveLength(1); // the Tag stays in its original Portfolio
    });

    it("re-pointing at the **current** Portfolio (no real move) keeps Tags, no false clear", async () => {
      const def = await portfolios(USER_A).ensureDefault();
      const acc = await makeAccount(USER_A);
      const tag = await tagsOf(USER_A).create({ portfolioId: def.id, name: "Long" });
      await tagsOf(USER_A).attach(acc.id, tag.id);
      // Target == current: no-op, must not trigger "move clears Tags".
      await portfolios(USER_A).assignAccount(acc.id, def.id);
      expect(await tagsOf(USER_A).listAccountLinks()).toHaveLength(1);
    });
  });

  describe("cross-user isolation", () => {
    it("listTagsByUser / listAccountTagsByUser return only the caller's", async () => {
      const pfA = await portfolios(USER_A).ensureDefault();
      const pfB = await portfolios(USER_B).ensureDefault();
      const accA = await makeAccount(USER_A);
      const tagA = await tagsOf(USER_A).create({ portfolioId: pfA.id, name: "Long" });
      await tagsOf(USER_A).attach(accA.id, tagA.id);
      await tagsOf(USER_B).create({ portfolioId: pfB.id, name: "Long" });
      expect(await tagsOf(USER_A).list()).toHaveLength(1);
      expect(await tagsOf(USER_B).list()).toHaveLength(1);
      expect(await tagsOf(USER_B).listAccountLinks()).toHaveLength(0);
    });
  });
});

describe("tab pins", () => {
  const tabPinsOf = forDomain((db) => db.tabPins);
  const tagsOf = forDomain((db) => db.tags);

  const accounts = forDomain((db) => db.accounts);
  const portfolios = forDomain((db) => db.portfolios);

  // Runs on a real database: tag pin FK cascade, FK-less connector pins surviving, and owner assertions all take effect.

  // Runs `create` without flattening failure into a reject: the `forDomain` handle returns a Promise, where die and fail look identical, so inspect the `Exit`.
  const createExit = (userId: string, input: Parameters<TabPinCreate>[0]) =>
    Effect.runPromiseExit(
      Effect.flatMap(Database, (db) => db.tabPins.create(input)).pipe(
        Effect.provide(Database.layer),
        provideCurrentUser(userId),
        provideDbClient(connection),
      ),
    );

  type TabPinCreate = Database["Service"]["tabPins"]["create"];

  describe("createTabPin", () => {
    it("creates a connector pin / tag pin, the two columns mutually exclusive", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      const cp = await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      expect(cp.connectorId).toBe("binance");
      expect(cp.tagId).toBeNull();
      const tp = await tabPinsOf(USER_A).create({ kind: "tag", tagId: tag.id });
      expect(tp.tagId).toBe(tag.id);
      expect(tp.connectorId).toBeNull();
      expect(await tabPinsOf(USER_A).list()).toHaveLength(2);
    });

    it("creates an account pin with only account_id set", async () => {
      await portfolios(USER_A).ensureDefault();
      const acc = await accounts(USER_A).create({
        connectorId: "binance",
        label: "B",
        creds: "x",
      });
      const ap = await tabPinsOf(USER_A).create({ kind: "account", accountId: acc.id });
      expect(ap.accountId).toBe(acc.id);
      expect(ap.tagId).toBeNull();
      expect(ap.connectorId).toBeNull();
    });

    it("a tag pin without tagId / connector pin without connectorId / account pin without accountId is rejected", async () => {
      await portfolios(USER_A).ensureDefault();
      await expect(tabPinsOf(USER_A).create({ kind: "tag" })).rejects.toThrow(
        "tag pin: requires tagId",
      );
      await expect(tabPinsOf(USER_A).create({ kind: "connector" })).rejects.toThrow(
        "connector pin: requires connectorId",
      );
      await expect(tabPinsOf(USER_A).create({ kind: "account" })).rejects.toThrow(
        "account pin: requires accountId",
      );
    });

    // Two kinds of rejection: `Effect.die` is a code bug (endpoint can only 500); `Effect.fail(InvalidInput)` is an invalid combination that can carry a readable message. `rejects.toThrow()` passes for both, so inspect the Cause.
    it("a missing field is a typed failure, not a defect", async () => {
      const exit = await createExit(USER_A, { kind: "tag" });
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(false);
        expect(Cause.findErrorOption(exit.cause).pipe(Option.getOrUndefined)).toBeInstanceOf(
          InvalidInput,
        );
      }
    });

    it("an account pin pointing at another user's account is rejected", async () => {
      await portfolios(USER_B).ensureDefault();
      const accB = await accounts(USER_B).create({ connectorId: "okx", label: "x", creds: "y" });
      await expect(
        tabPinsOf(USER_A).create({ kind: "account", accountId: accB.id }),
      ).rejects.toThrow();
    });

    it("a tag pin pointing at another user's Tag is rejected", async () => {
      const pfB = await portfolios(USER_B).create({ name: "B's" });
      const tagB = await tagsOf(USER_B).create({ portfolioId: pfB.id, name: "x" });
      await expect(tabPinsOf(USER_A).create({ kind: "tag", tagId: tagB.id })).rejects.toThrow();
    });
  });

  describe("cascade / survival", () => {
    it("deleting a Tag deletes its tag pin via FK cascade", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      await tabPinsOf(USER_A).create({ kind: "tag", tagId: tag.id });
      await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      expect(await tabPinsOf(USER_A).list()).toHaveLength(2);
      await tagsOf(USER_A).remove(tag.id);
      const left = await tabPinsOf(USER_A).list();
      expect(left).toHaveLength(1);
      expect(left[0]!.kind).toBe("connector"); // only the connector pin is left
    });

    it("deleting an account deletes its account pin via FK cascade; connector pins are unaffected", async () => {
      await portfolios(USER_A).ensureDefault();
      const acc = await accounts(USER_A).create({
        connectorId: "binance",
        label: "B",
        creds: "x",
      });
      await tabPinsOf(USER_A).create({ kind: "account", accountId: acc.id });
      await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      expect(await tabPinsOf(USER_A).list()).toHaveLength(2);
      await accounts(USER_A).remove(acc.id);
      const left = await tabPinsOf(USER_A).list();
      expect(left).toHaveLength(1);
      expect(left[0]!.kind).toBe("connector");
    });

    it("a connector pin survives when all accounts under it are deleted (no FK, shown empty)", async () => {
      await portfolios(USER_A).ensureDefault();
      const acc = await accounts(USER_A).create({
        connectorId: "binance",
        label: "B",
        creds: "x",
      });
      await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      await accounts(USER_A).remove(acc.id);
      expect(await tabPinsOf(USER_A).list()).toHaveLength(1); // the pin survives
    });
  });

  describe("update / reorder / delete + foreign ownership", () => {
    it("updateTabPinTarget changes the target (connector to tag)", async () => {
      const pf = await portfolios(USER_A).ensureDefault();
      const tag = await tagsOf(USER_A).create({ portfolioId: pf.id, name: "Long" });
      const pin = await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      await tabPinsOf(USER_A).updateTarget(pin.id, { kind: "tag", tagId: tag.id });
      const [after] = await tabPinsOf(USER_A).list();
      expect(after!.kind).toBe("tag");
      expect(after!.tagId).toBe(tag.id);
      expect(after!.connectorId).toBeNull();
    });

    it("reorderTabPins writes sortOrder in the given order", async () => {
      const a = await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      const b = await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "okx" });
      await tabPinsOf(USER_A).reorder([b.id, a.id]);
      expect((await tabPinsOf(USER_A).list()).map((p) => p.id)).toEqual([b.id, a.id]);
    });

    it("deleteTabPin unpins; modifying/deleting another user's pin has no effect", async () => {
      const pin = await tabPinsOf(USER_A).create({ kind: "connector", connectorId: "binance" });
      // B editing A's pin throws.
      await expect(
        tabPinsOf(USER_B).updateTarget(pin.id, { kind: "connector", connectorId: "okx" }),
      ).rejects.toThrow();
      // B deleting A's pin is scoped away: 0 rows affected (no throw), A's pin remains.
      await tabPinsOf(USER_B).remove(pin.id);
      expect(await tabPinsOf(USER_A).list()).toHaveLength(1);
      // A deleting their own: gone.
      await tabPinsOf(USER_A).remove(pin.id);
      expect(await tabPinsOf(USER_A).list()).toHaveLength(0);
    });
  });
});
