import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenValueHistoryFromRaw } from "@/lib/core/portfolio";
import { handleGetTokenValueHistory } from "@/lib/server/holdings/history";
import { NAMER } from "@/lib/server/oracle";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { dbFor, oracleDbFor } from "../_kit/db-effect";
import { addManualActivities } from "../_kit/manual-fns";
import { blockOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { DAY, seedAccount, seedSnapshot } from "../_kit/seed";
import { ticketOf } from "../_kit/ticket";
import { freshUser, otherUser } from "../_kit/user";

describe("portfolio/token-history", () => {
  // The curve is keyed by tokenId and includes only `kind === "spot"` rows.
  const USER = "h-holdings-history";
  const BTC = "token-btc";
  const NOW = 1_770_000_000_000; // fixed clock: every case is about relative time

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  const curve = async (input: {
    key: string;
    since?: number;
    portfolioId?: string;
    range?: "7d" | "30d" | "1y" | "all";
  }) => {
    const raw = await call(USER, handleGetTokenValueHistory(input));
    return tokenValueHistoryFromRaw(raw);
  };

  describe("getTokenValueHistory", () => {
    it("same token across three accounts → each point is their sum", async () => {
      const a = await seedAccount(USER, "甲", "binance");
      const b = await seedAccount(USER, "乙", "binance");
      const c = await seedAccount(USER, "丙", "binance");
      for (const [acc, value] of [
        [a, 100],
        [b, 200],
        [c, 300],
      ] as const) {
        await seedSnapshot(USER, acc.id, NOW - DAY, [{ tokenId: BTC, amount: 1, usdValue: value }]);
      }

      const series = await curve({ key: BTC });

      expect(series).toHaveLength(1);
      expect(series[0].total).toBe(600);
    });

    it("with since → only points inside the window", async () => {
      const acc = await seedAccount(USER, "甲", "binance");
      await seedSnapshot(USER, acc.id, NOW - 10 * DAY, [{ tokenId: BTC, amount: 1, usdValue: 10 }]);
      await seedSnapshot(USER, acc.id, NOW - DAY, [{ tokenId: BTC, amount: 1, usdValue: 20 }]);

      const series = await curve({ key: BTC, since: NOW - 2 * DAY });

      expect(series.map((p) => p.total)).toEqual([20]);
    });

    it("other users' snapshots stay out of my curve", async () => {
      const theirs = await seedAccount(otherUser(USER), "他们的", "binance");
      await seedSnapshot(otherUser(USER), theirs.id, NOW, [
        { tokenId: BTC, amount: 1, usdValue: 999 },
      ]);
      const mine = await seedAccount(USER, "甲", "binance");
      await seedSnapshot(USER, mine.id, NOW, [{ tokenId: BTC, amount: 1, usdValue: 100 }]);

      const series = await curve({ key: BTC });

      expect(series.at(-1)?.total).toBe(100);
    });

    // The drawer's holding value counts only the selected portfolio's active accounts; the chart behind it must too.
    describe("portfolio scope", () => {
      const twoPortfolios = async () => {
        const def = await db(USER).portfolios.ensureDefault();
        const watch = await db(USER).portfolios.create({ name: "Watch" });
        const a1 = await seedAccount(USER, "A1", "binance");
        const a2 = await seedAccount(USER, "A2", "binance");
        const b1 = await seedAccount(USER, "B1", "binance");
        await db(USER).portfolios.assignAccount(a1.id, def.id);
        await db(USER).portfolios.assignAccount(a2.id, def.id);
        await db(USER).portfolios.assignAccount(b1.id, watch.id);
        await seedSnapshot(USER, a1.id, NOW - DAY, [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
        await seedSnapshot(USER, a2.id, NOW - DAY, [{ tokenId: BTC, amount: 1, usdValue: 20 }]);
        await seedSnapshot(USER, b1.id, NOW - DAY, [{ tokenId: BTC, amount: 1, usdValue: 5000 }]);
        return { defaultId: def.id, watchId: watch.id, a2 };
      };

      it("each portfolio's curve sums only its own accounts; no id means the default", async () => {
        const { defaultId, watchId } = await twoPortfolios();

        expect((await curve({ key: BTC, portfolioId: defaultId })).map((p) => p.total)).toEqual([
          120,
        ]);
        expect((await curve({ key: BTC, portfolioId: watchId })).map((p) => p.total)).toEqual([
          5000,
        ]);
        expect((await curve({ key: BTC })).map((p) => p.total)).toEqual([120]);
      });

      it("archived accounts stay out, as they do from the holding value", async () => {
        const { defaultId, a2 } = await twoPortfolios();
        await db(USER).accounts.setArchived(a2.id, true);

        expect((await curve({ key: BTC, portfolioId: defaultId })).map((p) => p.total)).toEqual([
          100,
        ]);
      });

      it("someone else's portfolio id falls back to my default", async () => {
        await twoPortfolios();
        const theirs = await db(otherUser(USER)).portfolios.create({ name: "Theirs" });

        expect((await curve({ key: BTC, portfolioId: theirs.id })).map((p) => p.total)).toEqual([
          120,
        ]);
      });

      it("long window samples only the portfolio's rows", async () => {
        const { watchId } = await twoPortfolios();

        const raw = await call(
          USER,
          handleGetTokenValueHistory({ key: BTC, range: "all", portfolioId: watchId }),
        );

        expect(raw.rows.map((r) => r.totalUsd)).toEqual([5000]);
      });
    });

    // Manual accounts write no snapshots: their part of the curve is the ledger amount at each point
    // times the price the portfolio chart uses (daily price history, else the ledger's latest price).
    describe("manual accounts", () => {
      // NOW sits 2h40m into UTC day 20486; the ledger grid samples each day's last millisecond.
      const dayEnd = (bucket: number) => (bucket + 1) * DAY - 1;
      const custom = { symbol: "GOLDBAR", unitPrice: 100 };
      const bitcoin = { symbol: "BTC", unitPrice: 900, ticket: ticketOf("bitcoin") };

      beforeEach(async () => {
        await sql("DELETE FROM token_daily_prices");
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const manualAccount = async (label: string, portfolioId?: string) => {
        const acc = await dbFor(USER).accounts.create({
          connectorId: "manual",
          label,
          creds: JSON.stringify({ tokens: "[]" }),
        });
        if (portfolioId) await db(USER).portfolios.assignAccount(acc.id, portfolioId);
        return acc;
      };
      const holdingId = async (accountId: string) =>
        (await dbFor(USER).manual.listHoldings(accountId, NAMER))[0].id;

      it("manual only, no price history: buy then partial sell steps the curve at ledger prices, every range", async () => {
        const acc = await manualAccount("金库");
        await addManualActivities(USER, acc.id, [
          { token: custom, kind: "add", amount: 2, occurredAt: NOW - 5 * DAY, price: 100 },
          { token: custom, kind: "reduce", amount: 0.5, occurredAt: NOW - 2 * DAY, price: 120 },
        ]);
        const key = await holdingId(acc.id);
        // Another token in the same account is not part of this token's curve.
        await addManualActivities(USER, acc.id, [
          {
            token: { symbol: "SILVERBAR", unitPrice: 7 },
            kind: "add",
            amount: 3,
            occurredAt: NOW - 6 * DAY,
            price: 7,
          },
        ]);

        // 2 × 100 until the sell on day 20484, then 1.5 × 120.
        expect((await curve({ key, range: "30d" })).map((p) => p.total)).toEqual([
          200, 200, 200, 200, 180, 180, 180,
        ]);
        expect((await curve({ key, range: "7d" })).map((p) => p.t)).toEqual([
          NOW - 5 * DAY,
          dayEnd(20481),
          dayEnd(20482),
          dayEnd(20483),
          dayEnd(20484),
          dayEnd(20485),
          NOW,
        ]);
        // Long windows send steps only (unchanged days dropped in SQL): the sell is the last change.
        for (const range of ["1y", "all"] as const) {
          expect(await curve({ key, range })).toEqual([
            { t: NOW - 5 * DAY, total: 200 },
            { t: dayEnd(20484), total: 180 },
          ]);
        }
      });

      it("synced and manual in the same portfolio: the manual part follows daily prices", async () => {
        const def = await db(USER).portfolios.ensureDefault();
        const manual = await manualAccount("冷钱包", def.id);
        await addManualActivities(USER, manual.id, [
          { token: bitcoin, kind: "add", amount: 1, occurredAt: NOW - 3 * DAY, price: 900 },
        ]);
        const key = await holdingId(manual.id);
        await oracleDbFor(USER).tokenPrices.putDaily(key, [
          { dayBucket: 20483, unitPrice: 1000 },
          { dayBucket: 20484, unitPrice: 1100 },
          { dayBucket: 20485, unitPrice: 1200 },
        ]);
        const synced = await seedAccount(USER, "交易所", "binance");
        await db(USER).portfolios.assignAccount(synced.id, def.id);
        await seedSnapshot(USER, synced.id, NOW - DAY, [
          { tokenId: key, amount: 0.5, usdValue: 500 },
        ]);

        // Manual 1 BTC at 1000 / 1100 / 1200 (today carries 1200 forward); +500 from the snapshot on.
        expect((await curve({ key, range: "30d" })).map((p) => p.total)).toEqual([
          1000, 1000, 1100, 1600, 1700, 1700,
        ]);
      });

      it("manual accounts in another portfolio or archived stay out", async () => {
        const def = await db(USER).portfolios.ensureDefault();
        const watch = await db(USER).portfolios.create({ name: "Watch" });
        const mine = await manualAccount("在场", def.id);
        const elsewhere = await manualAccount("别处", watch.id);
        const archived = await manualAccount("归档", def.id);
        for (const [acc, amount] of [
          [mine, 1],
          [elsewhere, 10],
          [archived, 100],
        ] as const) {
          await addManualActivities(USER, acc.id, [
            { token: custom, kind: "add", amount, occurredAt: NOW - 2 * DAY, price: 100 },
          ]);
        }
        await db(USER).accounts.setArchived(archived.id, true);
        const key = await holdingId(mine.id);

        expect((await curve({ key, portfolioId: def.id, range: "30d" })).at(-1)?.total).toBe(100);
        expect((await curve({ key, portfolioId: watch.id, range: "30d" })).at(-1)?.total).toBe(
          1000,
        );
      });

      it("long window over years of ledger: manual rows are capped in SQL like snapshot rows", async () => {
        const acc = await manualAccount("老账");
        await addManualActivities(USER, acc.id, [
          { token: bitcoin, kind: "add", amount: 1, occurredAt: NOW - 300 * DAY, price: 900 },
        ]);
        const key = await holdingId(acc.id);
        // A price that moves every day would otherwise send one row per day (301). Today has no
        // daily row, so it carries day 20485 (i = 299 → 1050) forward.
        await oracleDbFor(USER).tokenPrices.putDaily(
          key,
          Array.from({ length: 300 }, (_, i) => ({
            dayBucket: 20486 - 300 + i,
            unitPrice: 1000 + (i % 7) * 10,
          })),
        );

        const raw = await call(USER, handleGetTokenValueHistory({ key, range: "all" }));

        expect(raw.sampled).toBe(true);
        expect(raw.rows.length).toBeLessThanOrEqual(199);
        const totals = tokenValueHistoryFromRaw(raw).map((p) => p.total);
        expect(Math.min(...totals)).toBe(1000);
        expect(Math.max(...totals)).toBe(1060);
        expect(totals.at(-1)).toBe(1050);
      }, 60_000);
    });

    it("short window: sends only the token's spot totals (one row per account per day), no balance rows", async () => {
      const acc = await seedAccount(USER, "甲", "binance");
      await seedSnapshot(USER, acc.id, NOW, [
        { tokenId: BTC, amount: 1, usdValue: 100 },
        { tokenId: BTC, amount: 1, usdValue: 11, kind: "defi" },
        { tokenId: "token-eth", amount: 1, usdValue: 50 },
      ]);

      const raw = await call(USER, handleGetTokenValueHistory({ key: BTC, range: "30d" }));

      expect(raw.sampled).toBe(false);
      expect(raw.rows).toEqual([{ accountId: acc.id, takenAt: NOW, totalUsd: 100 }]);
    });

    it("long window (all): SQL caps rows per bucket; client min-max keeps extremes", async () => {
      const acc = await seedAccount(USER, "甲", "binance");
      // 250 daily snapshots would be 250 rows; the long window caps at 3 × 66 + 1 = 199 per account.
      for (let i = 0; i < 250; i++) {
        await seedSnapshot(USER, acc.id, NOW - i * DAY, [
          { tokenId: BTC, amount: 1, usdValue: 100 + (i % 7) * 10 },
        ]);
      }

      const raw = await call(USER, handleGetTokenValueHistory({ key: BTC, range: "all" }));

      expect(raw.sampled).toBe(true);
      expect(raw.rows.length).toBeGreaterThan(0);
      expect(raw.rows.length).toBeLessThanOrEqual(199);
      const series = tokenValueHistoryFromRaw(raw);
      expect(series.length).toBeLessThanOrEqual(82);
      expect(Math.min(...series.map((p) => p.total))).toBe(100);
      expect(Math.max(...series.map((p) => p.total))).toBe(160);
      // The last point is the latest snapshot (i = 0 → 100).
      expect(series.at(-1)).toEqual({ t: NOW, total: 100 });
    }, 120_000);
  });
});
