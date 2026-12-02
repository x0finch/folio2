import { Oracle } from "@folio/oracle";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAMER } from "@/lib/server/oracle";
import { handleUpdateValuationSettings } from "@/lib/server/settings/valuation";
import { sql } from "./_kit/database";
import { dbFor, globalDb } from "./_kit/db-effect";
import { addManualActivities, createManualAccount } from "./_kit/manual-fns";
import { call, readOverview } from "./_kit/run";
import { syncOne } from "./_kit/sync-fns";
import { ticketOf } from "./_kit/ticket";
import { freshUser } from "./_kit/user";

// User scenarios, each checked in three places: what was stored, its values, and what the screen row shows.
// Every function has its own tests but nothing walked the whole path (a custom coin borrowing a real coin's price; a
// picked coin missing its logo), and per-side tests can't catch a wrong value crossing a boundary. So this drives the real
// chain (a real database, real mint, the home page's real read and compose path) and stubs only fetching and outbound. Upstream is stubbed to record + throw:
// these paths never go outbound, so any call must be visible.

const USER = "user-scenarios";
const USDC_ID = "usd-coin";
const USDC_UPSTREAM = `${NAMER}/issued:${USDC_ID}`;
const USDC_ETH = "evm:1/contract:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const MARKET_PRICE = 0.9998;

let outbound: string[] = [];

beforeEach(async () => {
  await sql("DELETE FROM global_token_ref_index");
  await freshUser(USER);
  outbound = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    outbound.push(String(input));
    throw new Error(`scenario must not go outbound, but requested ${String(input)}`);
  });
});

afterEach(() => vi.restoreAllMocks());

// -- check 3: the screen row --
// What the home page renders, through the same handlers and client compose step (`_kit/run.ts`).
const overview = () => readOverview(USER);

const holdingOf = (view: Awaited<ReturnType<typeof overview>>, symbol: string) =>
  view.holdings.find((h) => h.token.symbol === symbol);

// -- checks 1/2: stored rows --
async function tokenRows() {
  const results = await sql<{
    id: string;
    symbol: string;
    name: string;
    logo: string | null;
    unitPrice: number | null;
    selfPrice: number | null;
  }>(
    'SELECT id, symbol, name, logo, unit_price AS "unitPrice", self_price AS "selfPrice" FROM tokens WHERE user_id = ? ORDER BY symbol',
    USER,
  );
  return results;
}

async function refRows(tokenId: string) {
  const results = await sql<{ namer: string; localName: string }>(
    'SELECT namer, local_name AS "localName" FROM token_refs WHERE user_id = ? AND token_id = ? ORDER BY namer',
    USER,
    tokenId,
  );
  return results;
}

// Runs one refresh round on the reference layer through the real refresh path (`refreshStale`'s price and metadata halves),
// stubbing only CoinGecko's HTTP response; hand-writing `putInfo` would bypass `refreshStaleInfo` and leave symbol normalization untested.
// The stubbed symbol is deliberately lowercase (`usdc`), as CoinGecko really returns it.
async function upstreamRefreshed(tokenId: string): Promise<void> {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    outbound.push(url.pathname);
    const body = url.pathname.includes("/coins/markets")
      ? [
          {
            id: USDC_ID,
            symbol: "usdc", // upstream gives lowercase
            name: "USDC",
            image: "https://cgk/usdc.png",
            current_price: MARKET_PRICE,
            market_cap_rank: 5,
            price_change_percentage_24h: 0.01,
            last_updated: new Date(Date.now()).toISOString(),
          },
        ]
      : url.pathname.includes("/simple/price")
        ? { [USDC_ID]: { usd: MARKET_PRICE, usd_24h_change: 0.01 } }
        : (() => {
            throw new Error(`stub does not cover this endpoint: ${url.pathname}`);
          })();
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  await call(
    USER,
    Effect.flatMap(Oracle, (o) => o.tokens.refreshStale([tokenId])),
  );
  // After refreshing, restore the throw-on-outbound stub: display assertions still require zero outbound calls.
  outbound = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    outbound.push(String(input));
    throw new Error(`scenario must not go outbound, but requested ${String(input)}`);
  });
}

// -- scenario 1: a coin picked in the dropdown --
describe("scenario: add a coin manually, picked USDC in the dropdown", () => {
  const add = () =>
    createManualAccount(
      USER,
      "M",
      JSON.stringify([
        { symbol: "USDC", unitPrice: "777", amount: "10", ticket: ticketOf(USDC_ID) },
      ]),
    );

  it("1 stored: one token row, with **only the upstream ref** attached", async () => {
    await add();
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    // When a coin is picked, the provider ref and the upstream ref are the same string, so it dedupes to one (else a PK clash).
    expect(await refRows(rows[0].id)).toEqual([{ namer: NAMER, localName: `issued:${USDC_ID}` }]);
    expect(outbound).toEqual([]); // the write path goes nowhere
  });

  // Price is not stored in a tokens column: the opening price entered in the form becomes the ledger's first entry (the ledger is the only price source).
  it("2 data: symbol normalized to uppercase; opening price on the ledger, both tokens columns empty", async () => {
    await add();
    const [row] = await tokenRows();
    expect(row.symbol).toBe("USDC"); // not the lowercase coin id from the ticket
    expect(row.selfPrice).toBeNull();
    expect(row.unitPrice).toBeNull(); // upstream hasn't refreshed yet
    const results = await sql<{ kind: string; price: number | null }>(
      "SELECT kind, price FROM manual_activity WHERE token_id = ?",
      row.id,
    );
    expect(results).toEqual([{ kind: "set", price: 777 }]);
  });

  it("3 display: after the upstream refresh, uses the market price and the upstream name/image", async () => {
    await add();
    const [row] = await tokenRows();
    await upstreamRefreshed(row.id);

    const h = holdingOf(await overview(), "USDC");
    expect(h?.token.id).toBe(row.id); // has an identity -> went through the enrich gate
    // The image goes through the proxy endpoint, not the upstream URL (browsers must not hit CGK's CDN, which would leak holdings).
    expect(h?.token.logo).toBe(`/api/logo/token/${row.id}`);
    expect(h?.totalValue).toBeCloseTo(10 * MARKET_PRICE, 6); // not 10 x 777
    expect(outbound).toEqual([]); // display is cache-only
  });

  // No price in either cache layer (fresh user, never refreshed): fall back to the user's unit price rather than $0;
  // after a refresh the market price takes over, pinned by the previous case.
  it("3 display: neither layer has a price yet -> falls back to the user's unit price, not $0", async () => {
    await add();
    const h = holdingOf(await overview(), "USDC");
    expect(h?.totalValue).toBe(10 * 777);
  });
});

// -- scenario 2: no coin picked, typed a same-named one --
describe("scenario: add a coin manually, not picked, typed USDC", () => {
  const add = () =>
    createManualAccount(
      USER,
      "M",
      JSON.stringify([{ symbol: "USDC", unitPrice: "777", amount: "10" }]),
    );

  it("1 stored: one token row, only the `manual/custom:` ref, **not** the upstream one", async () => {
    await add();
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(await refRows(rows[0].id)).toEqual([{ namer: "manual", localName: "custom:USDC" }]);
  });

  it("2 data: opening price on the ledger, market price always empty (no upstream to ask)", async () => {
    await add();
    const [row] = await tokenRows();
    expect(row.selfPrice).toBeNull();
    expect(row.unitPrice).toBeNull();
    const results = await sql<{ price: number | null }>(
      "SELECT price FROM manual_activity WHERE token_id = ?",
      row.id,
    );
    expect(results).toEqual([{ price: 777 }]);
  });

  // Verified from the screen side: display must use the own price, not mark to market.
  it("3 display: uses their price, no logo -- even with a real same-named USDC in the reference layer", async () => {
    await add();
    // Another account picks the real USDC so the reference layer holds a refreshed, same-named coin with price and image.
    await createManualAccount(
      USER,
      "Picked",
      JSON.stringify([{ symbol: "USDC", unitPrice: "1", amount: "1", ticket: ticketOf(USDC_ID) }]),
    );
    // Refresh the picked row to have price and image; both rows are named USDC, told apart by their ref row.
    let pickedId: string | undefined;
    let customId: string | undefined;
    for (const r of await tokenRows()) {
      const namer = (await refRows(r.id))[0]?.namer;
      if (namer === NAMER) pickedId = r.id;
      if (namer === "manual") customId = r.id;
    }
    expect(pickedId).toBeDefined();
    expect(customId).toBeDefined();
    await upstreamRefreshed(pickedId as string);

    const view = await overview();
    const custom = view.holdings.find((h) => h.token.id === customId);
    expect(custom?.totalValue).toBe(10 * 777); // their own price
    expect(custom?.token.logo).toBeUndefined(); // didn't borrow the real USDC's image
    // Control: the real one on the same screen does have image and market price, else this passes even with nothing refreshed.
    const picked = view.holdings.find((h) => h.token.id === pickedId);
    expect(picked?.token.logo).toBe(`/api/logo/token/${pickedId}`);
    expect(picked?.totalValue).toBeCloseTo(MARKET_PRICE, 6);
    // Both are named USDC but don't aggregate: two rows on screen.
    expect(view.holdings.filter((h) => h.token.symbol === "USDC")).toHaveLength(2);
    expect(outbound).toEqual([]);
  });
});

// -- scenario 2, second half: the other write paths --
// Two entry points add a coin: (1) createManualAccount (first coin when creating; form has a unit-price field) and
// (3) addManualActivities (drawer "log an activity", mints the coin; no unit-price field).
// (3) is the risky one: the form only has the trade price and the unit price is backfilled asynchronously after picking a coin; a typed
// coin has no ticket so the backfill never runs and unitPrice stays 0. Every path needs a test.
describe("scenario: the other write path for adding a coin manually", () => {
  async function manualAccount() {
    const a = await createManualAccount(
      USER,
      "M",
      JSON.stringify([{ symbol: "BTC", unitPrice: "1", amount: "1", ticket: ticketOf("bitcoin") }]),
    );
    return a.id;
  }

  // This path's form has no unit-price field, only the trade price. Check 2 expects `self_price` to stay NULL:
  // copying the trade price in would store a derived value; the price is computed at display time from the ledger.
  it("3 logging an activity also mints the coin: no price stored, screen uses the trade price", async () => {
    const accountId = await manualAccount();
    const res = await addManualActivities(USER, accountId, [
      {
        // Typed coin: no ticket, so the frontend's "backfill market price" never runs and unitPrice can only be 0.
        token: { symbol: "SSGS", unitPrice: 0 },
        kind: "add",
        amount: 22,
        occurredAt: Date.now(),
        price: 888, // the only number the user gave
      },
    ]);
    expect(res.ok).toBe(true);

    const [row] = (await tokenRows()).filter((r) => r.symbol === "SSGS");
    expect(row.selfPrice).toBeNull(); // 2 stored: never declared, so NULL; the trade price isn't copied in
    const h = holdingOf(await overview(), "SSGS");
    expect(h?.totalValue).toBe(22 * 888); // 3 screen: 22 x 888, not $0
    expect(h?.token.logo).toBeUndefined(); // typed coins have no image
  });

  // A user adding a coin a second time: logging a newer trade price makes the current value follow it.
  it("3 logging a newer trade price -> current value follows the latest entry", async () => {
    const accountId = await manualAccount();
    const base = Date.now();
    await addManualActivities(USER, accountId, [
      {
        token: { symbol: "SSGS", unitPrice: 0 },
        kind: "add",
        amount: 22,
        occurredAt: base,
        price: 888,
      },
    ]);
    await addManualActivities(USER, accountId, [
      {
        token: { symbol: "SSGS", unitPrice: 0 },
        kind: "add",
        amount: 1,
        occurredAt: base + 1,
        price: 999,
      },
    ]);
    expect(holdingOf(await overview(), "SSGS")?.totalValue).toBe(23 * 999);
  });

  // The ledger is the only price source, so the latest entry always wins, even if far below the opening price.
  it("3 the opening price is just one ledger entry -- a later trade price takes over", async () => {
    const accountId = await manualAccount();
    await addManualActivities(USER, accountId, [
      {
        token: { symbol: "SSGS", unitPrice: 0 },
        kind: "add",
        amount: 10,
        occurredAt: Date.now(),
        price: 888,
      },
    ]);
    await addManualActivities(USER, accountId, [
      {
        token: { symbol: "SSGS", unitPrice: 0 },
        kind: "add",
        amount: 1,
        occurredAt: Date.now() + 1,
        price: 1,
      },
    ]);
    const [row] = (await tokenRows()).filter((r) => r.symbol === "SSGS");
    expect(row.selfPrice).toBeNull(); // nobody writes that column any more
    expect(holdingOf(await overview(), "SSGS")?.totalValue).toBe(11 * 1);
  });
});

// -- scenario 3: on-chain wallet sync --
describe("scenario: an on-chain wallet syncs one USDC", () => {
  const onchainBalance = {
    symbol: "USDC",
    amount: 5,
    value: 5,
    kind: "spot" as const,
    tokenRef: USDC_ETH,
  };

  async function syncOnchain(): Promise<string> {
    // The global mapping table includes this contract -> mint identifies it by address (not symbol).
    await globalDb.refIndex.putAll(
      [{ chainRef: USDC_ETH, upstreamRef: USDC_UPSTREAM }],
      Date.now(),
    );
    // The warm set leaves a local candidate for the symbol tier so it doesn't try to go back to source (no outbound in this scenario).
    await dbFor(USER).cache.put(
      "warm",
      {
        asOf: Date.now(),
        rows: [
          {
            info: { ref: USDC_UPSTREAM, symbol: "USDC", name: "USDC" },
            price: { unitPrice: MARKET_PRICE, marketCapRank: 5, asOf: Date.now() },
          },
        ],
      },
      60 * 60 * 1000,
    );
    const account = await dbFor(USER).accounts.create({
      connectorId: "evm",
      label: "w",
      creds: null,
    });
    const res = await syncOne(USER, {
      account: (await dbFor(USER).accounts.list()).find((a) => a.id === account.id) as never,
      balances: [onchainBalance as never],
    });
    if (!res.ok || !res.snapshotId) throw new Error(`sync failed: ${res.error ?? "no snapshot"}`);
    return res.snapshotId;
  }

  it("1 stored: one token row, **two** refs attached -- the on-chain one + the upstream one", async () => {
    await syncOnchain();
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(await refRows(rows[0].id)).toEqual([
      { namer: NAMER, localName: `issued:${USDC_ID}` },
      { namer: "evm:1", localName: "contract:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
    ]);
  });

  it("2 data: the snapshot row's token_id points at that row (identity fixed at write time)", async () => {
    const snapshotId = await syncOnchain();
    const [row] = await tokenRows();
    // symbol / token_ref no longer live on snapshots: identity is only token_id; the upstream naming is looked up via token_refs.
    const results = await sql<{ tokenId: string | null }>(
      'SELECT token_id AS "tokenId" FROM snapshot_balances WHERE snapshot_id = ?',
      snapshotId,
    );
    expect(results).toEqual([{ tokenId: row.id }]);
  });

  it("2 data: with the market source price switched on, the next sync stores the market value and keeps the wallet's price", async () => {
    await syncOnchain();
    const [row] = await tokenRows();
    await upstreamRefreshed(row.id);
    await call(USER, handleUpdateValuationSettings({ mode: "source-first" }));

    const snapshotId = await syncOnchain();
    const [stored] = await sql<{ usdValue: number; selfPrice: number | null }>(
      'SELECT usd_value AS "usdValue", self_price AS "selfPrice" FROM snapshot_balances WHERE snapshot_id = ?',
      snapshotId,
    );
    expect(stored.usdValue).toBeCloseTo(4.999, 9); // 5 x 0.9998, not the wallet's 5
    expect(stored.selfPrice).toBe(1);
  });

  it("3 display: after a refresh, has the upstream's name and image", async () => {
    await syncOnchain();
    const [row] = await tokenRows();
    await upstreamRefreshed(row.id);

    const h = holdingOf(await overview(), "USDC");
    expect(h?.token.logo).toBe(`/api/logo/token/${row.id}`);
    expect(h?.totalAmount).toBe(5);
  });

  // Canonical aggregation: the same coin from on-chain and from the manual pick merges into one row.
  it("3 display: aggregates with the same USDC picked manually into one row, quantities added", async () => {
    await syncOnchain();
    await createManualAccount(
      USER,
      "M",
      JSON.stringify([{ symbol: "USDC", unitPrice: "1", amount: "10", ticket: ticketOf(USDC_ID) }]),
    );
    const rows = await tokenRows();
    expect(rows).toHaveLength(1); // same upstream ref -> same row, no second one created
    await upstreamRefreshed(rows[0].id);

    const view = await overview();
    const usdc = view.holdings.filter((h) => h.token.symbol === "USDC");
    expect(usdc).toHaveLength(1);
    expect(usdc[0].totalAmount).toBe(15); // 5 on-chain + 10 manual
    expect(usdc[0].sources).toHaveLength(2); // two sources, each visible
  });
});

// -- scenario: a source with its own prices --
describe("scenario: an EVM wallet syncs a spot coin and a DeFi position", () => {
  // EVM values are authoritative (not mark-to-market): the provider's price is kept as the row's self price.
  const spotEth = {
    symbol: "ETH",
    amount: 2,
    price: 3000,
    value: 6000,
    kind: "spot" as const,
    tokenRef: "evm:1/native",
  };
  const aaveUsdc = {
    symbol: "USDC",
    amount: 100,
    value: 100,
    kind: "defi" as const,
    tokenRef: "evm:42161/contract:0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    meta: { protocol: "Aave V3" },
  };

  it("2 data: each row keeps amount, value, kind, chain, token and self price; the total is their sum", async () => {
    const account = await dbFor(USER).accounts.create({
      connectorId: "evm",
      label: "w",
      creds: null,
    });
    const res = await syncOne(USER, {
      account: (await dbFor(USER).accounts.list()).find((a) => a.id === account.id) as never,
      balances: [spotEth as never, aaveUsdc as never],
    });
    if (!res.ok || !res.snapshotId) throw new Error(`sync failed: ${res.error ?? "no snapshot"}`);

    const idOf = new Map((await tokenRows()).map((t) => [t.symbol, t.id]));
    const rows = await sql<{
      amount: number;
      usdValue: number;
      kind: string;
      platform: string;
      tokenId: string;
      selfPrice: number | null;
    }>(
      'SELECT amount, usd_value AS "usdValue", kind, platform, token_id AS "tokenId", self_price AS "selfPrice" FROM snapshot_balances WHERE snapshot_id = ? ORDER BY usd_value DESC',
      res.snapshotId,
    );
    expect(rows).toEqual([
      {
        amount: 2,
        usdValue: 6000,
        kind: "spot",
        platform: "evm:1",
        tokenId: idOf.get("ETH"),
        selfPrice: 3000,
      },
      {
        amount: 100,
        usdValue: 100,
        kind: "defi",
        platform: "evm:42161",
        tokenId: idOf.get("USDC"),
        selfPrice: 1,
      },
    ]);
    expect(idOf.get("ETH")).not.toBe(idOf.get("USDC"));
    const [snapshot] = await sql<{ totalUsd: number }>(
      'SELECT total_usd AS "totalUsd" FROM snapshots WHERE id = ?',
      res.snapshotId,
    );
    expect(snapshot.totalUsd).toBe(6100);
  });
});

// -- scenario: a user-defined source --
describe("scenario: a custom source reports a coin with its own price", () => {
  // What the custom upstream emits for a coin with no chain: keyed by host + symbol, valued at the
  // source's own price, which the market can't override for a coin it doesn't know.
  const reported = {
    symbol: "PTS",
    amount: 42,
    price: 7,
    value: 42 * 7,
    kind: "spot" as const,
    tokenRef: "custom/custom:API.VAULT.EXAMPLE:PTS",
  };

  async function syncCustom(): Promise<string> {
    const account = await dbFor(USER).accounts.create({
      connectorId: "custom",
      label: "vault",
      creds: null,
    });
    const res = await syncOne(USER, {
      account: (await dbFor(USER).accounts.list()).find((a) => a.id === account.id) as never,
      balances: [reported as never],
    });
    if (!res.ok || !res.snapshotId) throw new Error(`sync failed: ${res.error ?? "no snapshot"}`);
    return res.snapshotId;
  }

  it("1 stored: one token row with only the custom ref, and nothing asked upstream", async () => {
    await syncCustom();
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(await refRows(rows[0].id)).toEqual([
      { namer: "custom", localName: "custom:API.VAULT.EXAMPLE:PTS" },
    ]);
    expect(outbound).toEqual([]);
  });

  it("2 data: no market price, so the source's value is stored, never as a selfPrice", async () => {
    const snapshotId = await syncCustom();
    const results = await sql<{ amount: number; usdValue: number; selfPrice: number | null }>(
      'SELECT amount, usd_value AS "usdValue", self_price AS "selfPrice" FROM snapshot_balances WHERE snapshot_id = ?',
      snapshotId,
    );
    expect(results).toEqual([{ amount: 42, usdValue: 42 * 7, selfPrice: null }]);
  });

  it("3 display: the unpriced coin shows at the source's price", async () => {
    await syncCustom();
    const view = await overview();
    expect(holdingOf(view, "PTS")?.totalValue).toBe(42 * 7);
  });
});
