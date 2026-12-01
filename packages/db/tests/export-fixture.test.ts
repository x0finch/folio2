import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../src/connect";
import { user } from "../src/schema/auth";
import { forDomain } from "./effect";
import fixture from "./fixtures/d1-export.json";
import { readDump, type TransferHandles } from "./transfer-dump";

// Keeps `fixtures/d1-export.json` honest: it must be exactly what this build writes and then reads back through the export ops. The Postgres suite imports that file (tests/pg/import-d1-export.test.ts).
//
// The data leans on what differs between the two databases: floats that don't round-trip through decimal text carelessly, integers beyond 32 bits, raw JSON strings whose key order matters, non-ASCII and mixed-case text, NULL against empty.

const USER = "export-fixture-user";
const DAY = 86_400_000;
const T0 = 1_750_000_000_000;

const handles = (userId: string): TransferHandles => ({
  transfer: forDomain((db) => db.transfer)(userId),
  accounts: forDomain((db) => db.accounts)(userId),
  snapshots: forDomain((db) => db.snapshots)(userId),
  manual: forDomain((db) => db.manual)(userId),
});

beforeEach(async () => {
  const db = getDb(env);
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

async function seed(h: TransferHandles): Promise<void> {
  const btc = await h.transfer.importToken(
    { symbol: "BTC", name: "Bitcoin", logo: "https://l/btc.png", marketCapRank: 1 },
    [
      { namer: "coingecko", localName: "issued:bitcoin" },
      { namer: "bitcoin", localName: "native" },
    ],
  );
  const usdc = await h.transfer.importToken(
    { symbol: "USDC", name: "USD Coin", providerLogo: "https://p/usdc.png", marketCapRank: 7 },
    [
      { namer: "evm:1", localName: "contract:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
      { namer: "coingecko", localName: "issued:usd-coin" },
    ],
  );
  const odd = await h.transfer.importToken({ symbol: "ßtake", name: "Ünïcödé “quoted” 币 🚀" }, [
    { namer: "manual", localName: "custom:ßtake Ünïcödé" },
  ]);
  const lower = await h.transfer.importToken({ symbol: "usdc", name: "lower-case twin" }, [
    { namer: "solana", localName: "contract:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  ]);

  const wallet = await h.transfer.importAccount({
    connectorId: "evm",
    platform: "evm:1",
    label: "Main wallet",
    creds: '{"address":"0xAbC0000000000000000000000000000000000001"}',
  });
  const exchange = await h.transfer.importAccount({
    connectorId: "binance",
    label: "binance — Спот",
    creds: '{"zeta":"last key first","alpha":"semi_****"}',
    archivedAt: T0 + 3 * DAY,
  });
  const manual = await h.transfer.importAccount({
    connectorId: "manual",
    label: "éclair",
    creds: null,
  });

  await h.snapshots.write(wallet.id, {
    takenAt: T0,
    totalUsd: 0.1 + 0.2,
    note: [
      { title: "Wallet", icon: "info", content: [{ label: "gas", value: 0.000021, unit: "ETH" }] },
    ],
    balances: [
      { tokenId: btc, amount: 1e-8, usdValue: 0.00067891, kind: "spot", platform: "evm:1" },
      {
        tokenId: usdc,
        amount: 123456789.12345679,
        usdValue: 1.2345678901234567e8,
        kind: "defi",
        selfPrice: 0.9998,
        platform: "evm:1",
        meta: { protocol: "aave", z: 1, a: { nested: [1, 2, null] } },
        note: { title: "Supplied", content: "APY 3.1%" },
      },
    ],
  });
  await h.snapshots.write(wallet.id, {
    takenAt: T0 + DAY + 1,
    totalUsd: 1e21,
    balances: [
      { tokenId: odd, amount: -2.5, usdValue: 0, kind: "perp_position", meta: { coin: "ßtake" } },
      { tokenId: lower, amount: 5e-324, usdValue: 1.7976931348623157e308, kind: "spot" },
    ],
  });
  await h.snapshots.write(exchange.id, { takenAt: T0, totalUsd: 0, balances: [] });
  await h.snapshots.write(exchange.id, {
    takenAt: T0 + 1,
    totalUsd: 42.42,
    note: [{ title: "失败", icon: "error", content: "partial: 1 of 2 wallets" }],
    balances: [{ tokenId: btc, amount: 0.5, usdValue: 42.42, kind: "perp_equity" }],
  });

  await h.manual.recordActivity(manual.id, btc, {
    kind: "set",
    amount: 2,
    price: 30_000.5,
    occurredAt: T0 - 400 * DAY,
    createdAt: T0 - 400 * DAY + 7,
  });
  // Two entries that differ only in createdAt: distinct events whose order decides the fold.
  await h.manual.recordActivity(manual.id, btc, {
    kind: "add",
    amount: 0.1,
    occurredAt: T0,
    createdAt: T0 + 1,
  });
  await h.manual.recordActivity(manual.id, btc, {
    kind: "add",
    amount: 0.1,
    occurredAt: T0,
    createdAt: T0 + 2,
  });
  await h.manual.recordActivity(manual.id, odd, {
    kind: "reduce",
    amount: 1 / 3,
    price: 0,
    fee: 0.07,
    occurredAt: T0 + 5,
    memo: "",
    createdAt: T0 + 6,
  });
  await h.manual.recordActivity(wallet.id, usdc, {
    kind: "add",
    amount: 1e15,
    fee: 1.5,
    occurredAt: T0 + 5,
    memo: "memo with 'quotes', \"double\", \\ and 🚀\nsecond line",
    createdAt: T0 + 5,
  });
}

describe("the committed D1 export fixture", () => {
  it("is what this build writes and exports", async () => {
    const h = handles(USER);
    await seed(h);
    expect(await readDump(h)).toEqual(fixture);
  });
});
