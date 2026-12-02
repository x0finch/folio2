import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { manualActivity, tokens as tokensTable } from "../src/schema";
import { db, forDomain, forOracle, resetUser } from "./harness";

const manualOf = forDomain((db) => db.manual);

const accounts = forDomain((db) => db.accounts);
const tokensOf = forOracle((db) => db.tokens);

// A manual coin is a row in `tokens` (no manual_token table), so holdings are derived from the tokens in an account's ledger. These tests cover that derivation and the two ownership gates.

const USER_A = "user-a";
const USER_B = "user-b";
const NAMER = "coingecko";

beforeEach(async () => {
  await resetUser(USER_A);
  await resetUser(USER_B);
});

async function manualAccount(userId: string) {
  return accounts(userId).create({ connectorId: "manual", label: "M", creds: "{}" });
}

// Creates a token row for the user (production mints; this file doesn't test recognition). With `coinId`, also links that ref, which a holding's `ref` is read from.
async function mintToken(userId: string, symbol: string, coinId?: string): Promise<string> {
  return tokensOf(userId, NAMER).create({ symbol }, coinId ? [`${NAMER}/issued:${coinId}`] : []);
}

// Same, but the ref's localName is given whole by the caller (to feed non-`issued` shapes).
async function mintTokenWithRef(
  userId: string,
  symbol: string,
  localName: string,
): Promise<string> {
  return tokensOf(userId, NAMER).create({ symbol }, [`${NAMER}/${localName}`]);
}

describe("manual holdings (= tokens rows + ledger)", () => {
  it("which coins are held is derived from the ledger; ref reads the current namer's row", async () => {
    const acc = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC", "bitcoin");
    const eth = await mintToken(USER_A, "ETH");
    // BTC opened first, so it comes first (ordered by when holding began).
    await manualOf(USER_A).recordActivity(acc.id, btc, {
      kind: "set",
      amount: 1,
      occurredAt: 100,
    });
    await manualOf(USER_A).recordActivity(acc.id, eth, {
      kind: "set",
      amount: 2,
      occurredAt: 200,
    });

    const rows = await manualOf(USER_A).listHoldings(acc.id, NAMER);
    // The whole ref, not the right half: returning only `bitcoin` would make every caller re-add `<namer>/issued:` and so learn the current upstream.
    expect(rows.map((r) => [r.symbol, r.ref])).toEqual([
      ["BTC", `${NAMER}/issued:bitcoin`],
      ["ETH", null], // this namer hasn't recognised it yet
    ]);
  });

  // Whatever the right half's shape, `ref` is returned whole; rejecting typed names as coins is mint's job (`hasTrustedSymbol`).
  it("ref is shape-agnostic: contract addresses and typed names are returned whole too", async () => {
    const acc = await manualAccount(USER_A);
    const onchain = await mintTokenWithRef(USER_A, "SCAM", "contract:0xdead");
    const typed = await mintTokenWithRef(USER_A, "MYCOIN", "custom:MYCOIN");
    for (const [i, id] of [onchain, typed].entries()) {
      await manualOf(USER_A).recordActivity(acc.id, id, {
        kind: "set",
        amount: 1,
        occurredAt: 100 + i,
      });
    }

    const rows = await manualOf(USER_A).listHoldings(acc.id, NAMER);
    expect(rows.map((r) => [r.symbol, r.ref])).toEqual([
      ["SCAM", `${NAMER}/contract:0xdead`],
      ["MYCOIN", `${NAMER}/custom:MYCOIN`],
    ]);
  });

  it("a coin with no activity isn't this account's holding", async () => {
    const acc = await manualAccount(USER_A);
    await mintToken(USER_A, "BTC", "bitcoin"); // the token row exists but this account never touched it
    expect(await manualOf(USER_A).listHoldings(acc.id, NAMER)).toEqual([]);
  });

  // The same coin held by two manual accounts is one tokens row plus two ledgers.
  it("two accounts holding one coin: their amounts don't interfere, they share one token row", async () => {
    const a1 = await manualAccount(USER_A);
    const a2 = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC", "bitcoin");
    await manualOf(USER_A).recordActivity(a1.id, btc, { kind: "set", amount: 1, occurredAt: 1 });
    await manualOf(USER_A).recordActivity(a2.id, btc, { kind: "set", amount: 5, occurredAt: 1 });

    // Each sees only its own ledger: activity by token must carry accountId or amounts would mix.
    expect((await manualOf(USER_A).listActivityByToken(a1.id, btc)).map((r) => r.amount)).toEqual([
      1,
    ]);
    expect((await manualOf(USER_A).listActivityByToken(a2.id, btc)).map((r) => r.amount)).toEqual([
      5,
    ]);
    // Both recognise the coin, and it's the same row.
    expect((await manualOf(USER_A).listHoldings(a1.id, NAMER))[0].id).toBe(btc);
    expect((await manualOf(USER_A).listHoldings(a2.id, NAMER))[0].id).toBe(btc);
  });

  it("activity by token: ascending by occurred_at, carrying both (account, token) keys", async () => {
    const acc = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC");
    await manualOf(USER_A).recordActivity(acc.id, btc, {
      kind: "add",
      amount: 5,
      occurredAt: 200,
    });
    await manualOf(USER_A).recordActivity(acc.id, btc, {
      kind: "set",
      amount: 10,
      occurredAt: 100,
    });
    const rows = await manualOf(USER_A).listActivityByToken(acc.id, btc);
    expect(rows.map((r) => [r.kind, r.amount])).toEqual([
      ["set", 10],
      ["add", 5],
    ]);
    expect(rows.every((r) => r.tokenId === btc && r.accountId === acc.id)).toBe(true);
  });

  // Clearing a holding deletes this account's activity; the token row stays (it carries the upstream ref / name / logo, and other accounts may use it).
  it("clearing a holding deletes only this account's activity; the token row and other accounts are unaffected", async () => {
    const a1 = await manualAccount(USER_A);
    const a2 = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC", "bitcoin");
    await manualOf(USER_A).recordActivity(a1.id, btc, { kind: "set", amount: 1, occurredAt: 1 });
    await manualOf(USER_A).recordActivity(a2.id, btc, { kind: "set", amount: 5, occurredAt: 1 });

    await manualOf(USER_A).detachHolding(a1.id, btc);

    expect(await manualOf(USER_A).listHoldings(a1.id, NAMER)).toEqual([]);
    expect(await manualOf(USER_A).listHoldings(a2.id, NAMER)).toHaveLength(1);
    const rows = await db.select().from(tokensTable).where(eq(tokensTable.id, btc));
    expect(rows).toHaveLength(1); // the token row is still there
  });
});

describe("ownership: both gates must block", () => {
  it("recording activity on another user's token throws and doesn't attach to their coin", async () => {
    const acc = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC");
    const accB = await manualAccount(USER_B);
    // B uses their own account + A's tokenId: the account gate passes, the token gate must block.
    await expect(
      manualOf(USER_B).recordActivity(accB.id, btc, { kind: "set", amount: 1, occurredAt: 1 }),
    ).rejects.toThrow();
    expect(await manualOf(USER_A).listActivityByToken(acc.id, btc)).toEqual([]);
  });

  it("recording activity on another user's account throws", async () => {
    const acc = await manualAccount(USER_A);
    const tokenB = await mintToken(USER_B, "BTC");
    await expect(
      manualOf(USER_B).recordActivity(acc.id, tokenB, { kind: "set", amount: 1, occurredAt: 1 }),
    ).rejects.toThrow();
  });

  it("others can't read, edit or clear it", async () => {
    const acc = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC");
    await manualOf(USER_A).recordActivity(acc.id, btc, { kind: "set", amount: 1, occurredAt: 1 });

    await expect(manualOf(USER_B).listHoldings(acc.id, NAMER)).rejects.toThrow();
    await expect(manualOf(USER_B).detachHolding(acc.id, btc)).rejects.toThrow();
    expect(await manualOf(USER_A).listHoldings(acc.id, NAMER)).toHaveLength(1);
  });

  it("deleting the account cascades its ledger (token rows untouched; that's the reference layer)", async () => {
    const acc = await manualAccount(USER_A);
    const btc = await mintToken(USER_A, "BTC");
    await manualOf(USER_A).recordActivity(acc.id, btc, { kind: "set", amount: 1, occurredAt: 1 });

    await accounts(USER_A).remove(acc.id);

    const acts = await db.select().from(manualActivity);
    expect(acts.filter((r) => r.accountId === acc.id)).toEqual([]);
    const rows = await db.select().from(tokensTable).where(eq(tokensTable.id, btc));
    expect(rows).toHaveLength(1);
  });
});

describe("manual activity", () => {
  const manualOf = forDomain((db) => db.manual);

  const accounts = forDomain((db) => db.accounts);
  const tokensOf = forOracle((db) => db.tokens);

  const USER_A = "user-a";
  const USER_B = "user-b";

  beforeEach(async () => {
    await resetUser(USER_A);
    await resetUser(USER_B);
  });

  // Activity hangs off (account, token); the token is a row in `tokens` (production mints it; here the store is used directly).
  async function manualAccount(userId: string) {
    const acc = await accounts(userId).create({ connectorId: "manual", label: "M", creds: "{}" });
    const tokenId = await tokensOf(userId, "coingecko").create({ symbol: "BTC" }, []);
    return { id: acc.id, tokenId };
  }

  describe("manual_activity ops", () => {
    it("record + list (ordered by occurred_at)", async () => {
      const acc = await manualAccount(USER_A);
      await manualOf(USER_A).recordActivity(acc.id, acc.tokenId, {
        kind: "set",
        amount: 10,
        occurredAt: 100,
      });
      await manualOf(USER_A).recordActivity(acc.id, acc.tokenId, {
        kind: "add",
        amount: 5,
        occurredAt: 200,
      });
      const rows = await manualOf(USER_A).listActivityByAccount(acc.id);
      expect(rows.map((r) => [r.kind, r.amount])).toEqual([
        ["set", 10],
        ["add", 5],
      ]);
    });

    it("remove by id", async () => {
      const acc = await manualAccount(USER_A);
      await manualOf(USER_A).recordActivity(acc.id, acc.tokenId, {
        kind: "set",
        amount: 10,
        occurredAt: 1,
      });
      const [row] = await manualOf(USER_A).listActivityByAccount(acc.id);
      await manualOf(USER_A).removeActivity(acc.id, row.id);
      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toEqual([]);
    });

    it("scoped by owner: other user can't record / list / remove", async () => {
      const acc = await manualAccount(USER_A);
      await manualOf(USER_A).recordActivity(acc.id, acc.tokenId, {
        kind: "set",
        amount: 10,
        occurredAt: 1,
      });
      // B recording against A's token throws (assertTokenOwned: not theirs)
      await expect(
        manualOf(USER_B).recordActivity(acc.id, acc.tokenId, {
          kind: "add",
          amount: 1,
          occurredAt: 2,
        }),
      ).rejects.toThrow();
      // B listing A's account is empty (join limited by userId)
      expect(await manualOf(USER_B).listActivityByAccount(acc.id)).toEqual([]);
      // A still has only 1
      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toHaveLength(1);
    });
  });
});

describe("manual edit and batch", () => {
  // Manual ledger editing and batch commit (`activityOwner` / `updateActivity` / `commitBatch`): edits overwrite only given fields; others' activity reads as NotFound and stays untouched; a batch lands whole in commit order, and one foreign token aborts the whole batch. A real database via the production ticket path (`./effect`).

  const manualOf = forDomain((db) => db.manual);
  const accounts = forDomain((db) => db.accounts);
  const tokensOf = forOracle((db) => db.tokens);

  const USER_A = "user-manual-edit-a";
  const USER_B = "user-manual-edit-b";

  beforeEach(async () => {
    await resetUser(USER_A);
    await resetUser(USER_B);
  });

  async function manualAccount(userId: string, symbol = "BTC") {
    const acc = await accounts(userId).create({ connectorId: "manual", label: "M", creds: "{}" });
    const tokenId = await tokensOf(userId, "coingecko").create({ symbol }, []);
    return { id: acc.id, tokenId };
  }

  async function oneActivity(userId: string) {
    const acc = await manualAccount(userId);
    await manualOf(userId).recordActivity(acc.id, acc.tokenId, {
      kind: "add",
      amount: 10,
      price: 100,
      fee: 1,
      occurredAt: 500,
      memo: "first",
      createdAt: 42,
    });
    const [row] = await manualOf(userId).listActivityByAccount(acc.id);
    if (!row) throw new Error("seed failed");
    return { acc, row };
  }

  describe("activityOwner", () => {
    it("returns which account and coin the activity belongs to", async () => {
      const { acc, row } = await oneActivity(USER_A);
      expect(await manualOf(USER_A).activityOwner(row.id)).toEqual({
        tokenId: acc.tokenId,
        accountId: acc.id,
      });
    });

    it("another user's activity / an unknown id gives NotFound, indistinguishably", async () => {
      const { row } = await oneActivity(USER_A);
      await expect(manualOf(USER_B).activityOwner(row.id)).rejects.toThrow(
        `manual activity not found: ${row.id}`,
      );
      await expect(manualOf(USER_A).activityOwner("nope")).rejects.toThrow(
        "manual activity not found: nope",
      );
    });
  });

  describe("updateActivity", () => {
    it("overwrites only given fields; id / account / coin / createdAt untouched", async () => {
      const { acc, row } = await oneActivity(USER_A);

      const owner = await manualOf(USER_A).updateActivity(row.id, {
        kind: "reduce",
        amount: 3,
        price: null,
        fee: 2,
        occurredAt: 900,
        memo: null,
      });

      expect(owner).toEqual({ tokenId: acc.tokenId, accountId: acc.id });
      const [after] = await manualOf(USER_A).listActivityByAccount(acc.id);
      expect(after).toEqual({
        ...row,
        kind: "reduce",
        amount: 3,
        price: null,
        fee: 2,
        occurredAt: 900,
        memo: null,
      });
    });

    it("with one field given, the rest are unchanged", async () => {
      const { acc, row } = await oneActivity(USER_A);
      await manualOf(USER_A).updateActivity(row.id, { memo: "edited" });
      const [after] = await manualOf(USER_A).listActivityByAccount(acc.id);
      expect(after).toEqual({ ...row, memo: "edited" });
    });

    it("an empty patch neither fails nor changes anything, and still returns the ownership", async () => {
      const { acc, row } = await oneActivity(USER_A);
      expect(await manualOf(USER_A).updateActivity(row.id, {})).toEqual({
        tokenId: acc.tokenId,
        accountId: acc.id,
      });
      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toEqual([row]);
    });

    it("editing another user's activity gives NotFound and the row is unchanged", async () => {
      const { acc, row } = await oneActivity(USER_A);
      await expect(manualOf(USER_B).updateActivity(row.id, { amount: 999 })).rejects.toThrow(
        "manual activity not found",
      );
      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toEqual([row]);
    });
  });

  describe("commitBatch", () => {
    it("writes the holding declaration (symbol edit) plus a whole batch; same-instant entries sort by commit order", async () => {
      const acc = await manualAccount(USER_A, "old");
      const eth = await tokensOf(USER_A, "coingecko").create({ symbol: "ETH" }, []);

      await manualOf(USER_A).commitBatch({
        accountId: acc.id,
        declare: [{ id: acc.tokenId, symbol: "MYBTC" }],
        activities: [
          { tokenId: acc.tokenId, kind: "set", amount: 1, occurredAt: 100 },
          { tokenId: eth, kind: "add", amount: 2, price: 3000, fee: 1, occurredAt: 100, memo: "m" },
          { tokenId: acc.tokenId, kind: "add", amount: 4, occurredAt: 100 },
        ],
      });

      const rows = await manualOf(USER_A).listActivityByAccount(acc.id);
      expect(rows.map((r) => [r.tokenId, r.kind, r.amount, r.price, r.fee, r.memo])).toEqual([
        [acc.tokenId, "set", 1, null, null, null],
        [eth, "add", 2, 3000, 1, "m"],
        [acc.tokenId, "add", 4, null, null, null],
      ]);
      const [tok] = await db
        .select({ symbol: tokensTable.symbol })
        .from(tokensTable)
        .where(eq(tokensTable.id, acc.tokenId));
      expect(tok?.symbol).toBe("MYBTC");
    });

    it("a foreign coin in the batch writes no row, and my declaration isn't changed either", async () => {
      const acc = await manualAccount(USER_A, "mine");
      const theirs = await tokensOf(USER_B, "coingecko").create({ symbol: "X" }, []);

      await expect(
        manualOf(USER_A).commitBatch({
          accountId: acc.id,
          declare: [{ id: acc.tokenId, symbol: "renamed" }],
          activities: [
            { tokenId: acc.tokenId, kind: "set", amount: 1, occurredAt: 1 },
            { tokenId: theirs, kind: "set", amount: 1, occurredAt: 1 },
          ],
        }),
      ).rejects.toThrow(`token not owned: ${theirs}`);

      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toEqual([]);
      const [tok] = await db
        .select({ symbol: tokensTable.symbol })
        .from(tokensTable)
        .where(eq(tokensTable.id, acc.tokenId));
      expect(tok?.symbol).toBe("mine");
    });

    it("committing into another user's account gives NotFound and writes no row", async () => {
      const theirs = await manualAccount(USER_B);
      const mine = await tokensOf(USER_A, "coingecko").create({ symbol: "BTC" }, []);

      await expect(
        manualOf(USER_A).commitBatch({
          accountId: theirs.id,
          declare: [],
          activities: [{ tokenId: mine, kind: "set", amount: 1, occurredAt: 1 }],
        }),
      ).rejects.toThrow("not found");
      expect(await manualOf(USER_B).listActivityByAccount(theirs.id)).toEqual([]);
    });

    it("an empty plan writes nothing and doesn't fail", async () => {
      const acc = await manualAccount(USER_A);
      await manualOf(USER_A).commitBatch({ accountId: acc.id, declare: [], activities: [] });
      expect(await manualOf(USER_A).listActivityByAccount(acc.id)).toEqual([]);
    });
  });
});
