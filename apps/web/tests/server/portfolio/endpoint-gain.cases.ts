import { beforeEach, describe, expect, it } from "vitest";
import { floorToHour } from "@/lib/core/portfolio";
import { handleCreateManualActivities } from "@/lib/server/manual-activities/create";
import { oracleDbFor } from "../_kit/db-effect";
import {
  createManualAccount,
  editManualActivity,
  loadManualAccountDetail,
} from "../_kit/manual-fns";
import { blockOutbound } from "../_kit/outbound";
import { call, readOverview } from "../_kit/run";
import { DAY, HOUR, seedAccount, seedManualAccount, seedSnapshot } from "../_kit/seed";
import { ticketOf } from "../_kit/ticket";
import { freshUser } from "../_kit/user";

// 24h P&L is now minus baseline, computed client-side in `overviewFromSnapshotData`. Rules:
//   · baseline = latest snapshot in [anchor-7d, anchor-24h]; anchor = now floored to the hour;
//   · no baseline (synced account < 24h old, or offline > 7 days) → that account contributes no P&L;
//   · a manual account's baseline adds the ledger's flows since 24h ago, so flows are not P&L; a
//     market coin is valued at market prices only (`marketBaselineValue`);
//   · new accounts/tokens still count fully toward the total (treated as deposits).
describe("portfolio/endpoint-gain", () => {
  const USER = "h-pf-endpoint-gain";
  const BTC = "token-btc";
  const ETH = "token-eth";

  let ANCHOR = 0;

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    ANCHOR = floorToHour(Date.now());
  });

  it("with a baseline → portfolio and holdings are now minus 24h ago", async () => {
    const acc = await seedAccount(USER, "钱包", "bitcoin");
    await seedSnapshot(USER, acc.id, ANCHOR - DAY, [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
    await seedSnapshot(USER, acc.id, ANCHOR, [{ tokenId: BTC, amount: 1, usdValue: 130 }]);

    const view = await readOverview(USER);
    expect(view.gain24h?.amount).toBeCloseTo(30, 6);
    expect(view.gain24h?.pct).toBeCloseTo(30, 6);
    const btc = view.holdings.find((h) => h.key === BTC);
    expect(btc?.gain24h?.amount).toBeCloseTo(30, 6);
    expect(btc?.gain24h?.pct).toBeCloseTo(30, 6);
  });

  it("whole portfolio created today (no baseline) → portfolio and holdings P&L null", async () => {
    const acc = await seedAccount(USER, "新号", "bitcoin");
    await seedSnapshot(USER, acc.id, ANCHOR, [{ tokenId: BTC, amount: 1, usdValue: 130 }]);

    const view = await readOverview(USER);
    expect(view.gain24h).toBeNull();
    expect(view.holdings[0]?.gain24h).toBeNull();
  });

  it("whole portfolio offline > 7 days (no baseline) → portfolio and holdings P&L null", async () => {
    const acc = await seedAccount(USER, "断线", "bitcoin");
    await seedSnapshot(USER, acc.id, ANCHOR - 8 * DAY, [
      { tokenId: BTC, amount: 1, usdValue: 130 },
    ]);

    const view = await readOverview(USER);
    expect(view.gain24h).toBeNull();
    expect(view.holdings[0]?.gain24h).toBeNull();
  });

  it("new (no baseline) and old accounts mixed → only accounts with a baseline count", async () => {
    const old = await seedAccount(USER, "老号", "bitcoin");
    await seedSnapshot(USER, old.id, ANCHOR - DAY, [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
    await seedSnapshot(USER, old.id, ANCHOR, [{ tokenId: BTC, amount: 1, usdValue: 130 }]);
    const fresh = await seedAccount(USER, "新号", "binance");
    await seedSnapshot(USER, fresh.id, ANCHOR, [{ tokenId: ETH, amount: 1, usdValue: 50 }]);

    const view = await readOverview(USER);
    // Portfolio P&L comes only from the old account: 130 − 100 = +30.
    expect(view.gain24h?.amount).toBeCloseTo(30, 6);
    expect(view.gain24h?.pct).toBeCloseTo(30, 6);
    // BTC has a baseline → +30; ETH exists only in the new account → null.
    expect(view.holdings.find((h) => h.key === BTC)?.gain24h?.amount).toBeCloseTo(30, 6);
    expect(view.holdings.find((h) => h.key === ETH)?.gain24h).toBeNull();
    // Both accounts still count toward the total.
    expect(view.totalUsd).toBeCloseTo(130 + 50, 6);
    // The change says which part of the 180 it is about.
    expect(view.gain24h?.coveredUsd).toBeCloseTo(130, 6);
  });

  it("a token held partly in an account with no baseline → its row shows —, not the covered part's change", async () => {
    const old = await seedAccount(USER, "老号", "bitcoin");
    await seedSnapshot(USER, old.id, ANCHOR - DAY, [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
    await seedSnapshot(USER, old.id, ANCHOR, [{ tokenId: BTC, amount: 1, usdValue: 130 }]);
    const fresh = await seedAccount(USER, "新号", "binance");
    await seedSnapshot(USER, fresh.id, ANCHOR, [{ tokenId: BTC, amount: 2, usdValue: 260 }]);

    const view = await readOverview(USER);
    expect(view.holdings.find((h) => h.key === BTC)?.gain24h).toBeNull();
    // 130 of 390 has a baseline: under half, so the headline is — too.
    expect(view.gain24h).toBeNull();
  });

  it("gap of a few days within the 7-day window → latest in-window snapshot is the baseline", async () => {
    const acc = await seedAccount(USER, "断了几天", "bitcoin");
    // One snapshot 3 days ago (inside [anchor-7d, anchor-24h]) + one now, none at exactly 24h.
    await seedSnapshot(USER, acc.id, ANCHOR - 3 * DAY, [{ tokenId: BTC, amount: 1, usdValue: 90 }]);
    await seedSnapshot(USER, acc.id, ANCHOR, [{ tokenId: BTC, amount: 1, usdValue: 120 }]);

    const view = await readOverview(USER);
    // Baseline falls back to the 3-day-old 90; now 120 → +30.
    expect(view.gain24h?.amount).toBeCloseTo(30, 6);
  });

  it("manual account: baseline is its ledger 24h ago plus the flows since at their own price; one opened today counts its deposit", async () => {
    const gold = await seedManualAccount(USER, "金条", {
      symbol: "GOLD",
      unitPrice: 130,
      amount: 3,
    });
    await call(
      USER,
      handleCreateManualActivities({
        accountId: gold.id,
        drafts: [
          {
            token: { symbol: "GOLD", unitPrice: 100 },
            kind: "set",
            amount: 2,
            occurredAt: ANCHOR - 2 * DAY,
            price: 100,
          },
          {
            token: { symbol: "GOLD", unitPrice: 120 },
            kind: "add",
            amount: 1,
            occurredAt: ANCHOR - 12 * HOUR,
            price: 120,
          },
        ],
      }),
    );
    // Opened today: its whole balance arrived inside the window.
    await seedManualAccount(USER, "新手记", { symbol: "SILVER", unitPrice: 10, amount: 5 });

    const view = await readOverview(USER);
    // GOLD baseline: 2 held 24h ago × 100 = 200, plus 1 bought at 120 → 320; now 3 × 130 = 390 → +70
    // (2 × +30 on what was held, 1 × +10 on what was bought). The opening "set 3" changes nothing.
    // SILVER baseline: 5 deposited at 10 = 50; now 50 → 0. Total +70 over a 370 base.
    expect(view.gain24h?.amount).toBeCloseTo(70, 6);
    expect(view.gain24h?.pct).toBeCloseTo(18.918919, 5);
    expect(view.totalUsd).toBeCloseTo(390 + 50, 6);
  });

  it("manual account: a sale inside the window at its own price is neither gain nor loss", async () => {
    const gold = await seedManualAccount(USER, "金条", {
      symbol: "GOLD",
      unitPrice: 110,
      amount: 1,
    });
    await call(
      USER,
      handleCreateManualActivities({
        accountId: gold.id,
        drafts: [
          {
            token: { symbol: "GOLD", unitPrice: 100 },
            kind: "set",
            amount: 4,
            occurredAt: ANCHOR - 2 * DAY,
            price: 100,
          },
          {
            token: { symbol: "GOLD", unitPrice: 110 },
            kind: "reduce",
            amount: 3,
            occurredAt: ANCHOR - 6 * HOUR,
            price: 110,
          },
        ],
      }),
    );

    const view = await readOverview(USER);
    // Held 4 at 100 a day ago, sold 3 at 110 six hours ago; the seed's "set 1" now changes nothing.
    // Baseline 4 × 100 − 3 × 110 = 70; now 1 × 110 = 110 → +40, i.e. all 4 rose 10 while held. The
    // sale's 330 is not a loss.
    expect(view.gain24h?.amount).toBeCloseTo(40, 6);
  });

  describe("manual account holding a market coin: the 24h change is the market's move", () => {
    const openBtc = async (amount: number, typedPrice: number) => {
      const acc = await createManualAccount(
        USER,
        "冷钱包",
        JSON.stringify([
          { symbol: "BTC", unitPrice: typedPrice, amount, ticket: ticketOf("bitcoin") },
        ]),
      );
      const tokenId = (await readOverview(USER)).holdings[0]?.token.id as string;
      return { acc, tokenId };
    };
    const priceBtc = (tokenId: string, unitPrice: number, change24h: number) =>
      oracleDbFor(USER).tokenPrices.put(
        [{ tokenId, unitPrice, change24h, asOf: Date.now() }],
        HOUR,
      );

    it("typed at $50,000 while the market is at $60,000 and flat: no change, not +$10,000", async () => {
      const { tokenId } = await openBtc(1, 50_000);
      await priceBtc(tokenId, 60_000, 0);

      const view = await readOverview(USER);
      expect(view.totalUsd).toBeCloseTo(60_000, 6);
      expect(view.gain24h?.amount).toBeCloseTo(0, 6);
      expect(view.holdings.find((h) => h.key === tokenId)?.gain24h?.amount).toBeCloseTo(0, 6);
    });

    it("0.1 BTC bought in 2015 at $280, entered today: no change while the market is flat", async () => {
      const { acc, tokenId } = await openBtc(1, 60_000);
      await call(
        USER,
        handleCreateManualActivities({
          accountId: acc.id,
          drafts: [
            {
              token: { symbol: "BTC", unitPrice: 280, ticket: ticketOf("bitcoin") },
              kind: "add",
              amount: 0.1,
              occurredAt: Date.UTC(2015, 7, 2),
              price: 280,
            },
          ],
        }),
      );
      await priceBtc(tokenId, 60_000, 0);

      const view = await readOverview(USER);
      expect(view.gain24h?.amount).toBeCloseTo(0, 6);
    });

    it("held since 2015, market +10% in 24h: exactly 10% of the value 24h ago", async () => {
      const { acc, tokenId } = await openBtc(2, 280);
      const [opening] = (await loadManualAccountDetail(USER, acc.id)).activities;
      await editManualActivity(USER, opening?.id as string, { occurredAt: Date.UTC(2015, 7, 2) });
      await priceBtc(tokenId, 55_000, 10);

      // 2 BTC: 100,000 24h ago (55,000 / 1.1 each), 110,000 now.
      const view = await readOverview(USER);
      expect(view.totalUsd).toBeCloseTo(110_000, 6);
      expect(view.gain24h?.amount).toBeCloseTo(10_000, 6);
      expect(view.gain24h?.pct).toBeCloseTo(10, 6);
    });
  });
});
