import { beforeEach, describe, expect, it } from "vitest";
import { buildAccountValueHistory } from "@/lib/core/history";
import { handleGetAccountHistory } from "@/lib/server/accounts/history";
import { blockOutbound } from "../_kit/outbound";
import { call, callExit } from "../_kit/run";
import { DAY, seedAccount, seedManualAccount, seedSnapshot } from "../_kit/seed";
import { freshUser, otherUser } from "../_kit/user";

describe("accounts/history", () => {
  // The endpoint returns raw points; windowing and downsampling happen client-side, so `curve()`
  // replays the drawer's two steps.
  const USER = "h-acc-history";
  const BTC = "token-btc";

  let NOW = 0;
  const ago = (ms: number) => NOW - ms;

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
    NOW = Date.now();
  });

  const curve = async (input: { accountId: string; since?: number; connectorId?: string }) => {
    const raw = await call(USER, handleGetAccountHistory(input));
    return buildAccountValueHistory(raw.rows, raw.live, { sampled: raw.sampled });
  };

  describe("getAccountHistory", () => {
    it("manual account → curve from the ledger, last point at current price", async () => {
      const acc = await seedManualAccount(USER, "手记", {
        symbol: "BTC",
        unitPrice: 100,
        amount: 2,
      });

      const raw = await call(
        USER,
        handleGetAccountHistory({ accountId: acc.id, connectorId: "manual" }),
      );
      const series = buildAccountValueHistory(raw.rows, raw.live, { sampled: raw.sampled });

      expect(series.length).toBeGreaterThan(0);
      // The last point is the live mark-to-market "now" (2 BTC at the unit price, no market price
      // here), not an old snapshot's time.
      expect(raw.live?.total).toBe(200);
      expect(series.at(-1)).toEqual(raw.live);
    });

    it("never synced → empty curve, no error", async () => {
      const acc = await seedAccount(USER, "甲", "bitcoin");

      expect(await curve({ accountId: acc.id })).toEqual([]);
    });

    it("negative points (perp underwater) → returned as-is, curve crosses 0", async () => {
      const acc = await seedAccount(USER, "永续", "hyperliquid");
      await seedSnapshot(USER, acc.id, ago(2 * DAY), [
        { tokenId: BTC, amount: 1, usdValue: 100, kind: "perp_equity" },
      ]);
      await seedSnapshot(USER, acc.id, ago(DAY), [
        { tokenId: BTC, amount: 1, usdValue: -50, kind: "perp_equity" },
      ]);

      const series = await curve({ accountId: acc.id });

      expect(series.map((p) => p.total)).toEqual([100, -50]);
    });

    // The window is the response's upper bound: points aren't downsampled server-side, so without
    // `since` a year-old account would ship its whole history.
    it("only raw points inside the window are sent", async () => {
      const acc = await seedAccount(USER, "甲", "bitcoin");
      await seedSnapshot(USER, acc.id, ago(40 * DAY), [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
      await seedSnapshot(USER, acc.id, ago(DAY), [{ tokenId: BTC, amount: 1, usdValue: 120 }]);

      const all = await call(USER, handleGetAccountHistory({ accountId: acc.id }));
      const month = await call(
        USER,
        handleGetAccountHistory({ accountId: acc.id, since: NOW - 30 * DAY, range: "30d" }),
      );

      expect(Object.keys(all).sort()).toEqual(["live", "rows", "sampled"]);
      expect(all.sampled).toBe(true);
      expect(all.rows).toHaveLength(2); // two points: min-max path returns them as-is
      expect(month.rows).toHaveLength(1); // the 40-day-old row is not sent
      expect(month.rows[0]?.totalUsd).toBe(120);
    });

    it("30d reads each day's open / low / high / close, 7d every snapshot", async () => {
      const acc = await seedAccount(USER, "甲", "bitcoin");
      const day = Math.floor(ago(3 * DAY) / DAY) * DAY;
      const hour = 3_600_000;
      for (const [h, usd] of [
        [1, 10],
        [2, 50],
        [3, 5],
        [4, 30],
        [5, 20],
        [6, 40],
      ]) {
        await seedSnapshot(USER, acc.id, day + h * hour, [
          { tokenId: BTC, amount: 1, usdValue: usd },
        ]);
      }

      const totals = async (range: "7d" | "30d", days: number) =>
        (
          await call(
            USER,
            handleGetAccountHistory({ accountId: acc.id, since: NOW - days * DAY, range }),
          )
        ).rows.map((r) => r.totalUsd);

      expect(await totals("7d", 7)).toEqual([10, 50, 5, 30, 20, 40]);
      expect(await totals("30d", 30)).toEqual([10, 50, 5, 40]);
    });

    // Manual grids must be computed from the first activity; the window only limits what's sent.
    it("manual account: full grid computed, only the window sent", async () => {
      const acc = await seedManualAccount(USER, "手记", {
        symbol: "BTC",
        unitPrice: 100,
        amount: 2,
      });

      const all = await call(
        USER,
        handleGetAccountHistory({ accountId: acc.id, connectorId: "manual" }),
      );
      const future = await call(
        USER,
        handleGetAccountHistory({
          accountId: acc.id,
          since: NOW + 30 * DAY,
          connectorId: "manual",
        }),
      );

      expect(all.rows.length).toBeGreaterThan(0);
      expect(future.rows).toEqual([]);
    });

    it("someone else's account → rejected", async () => {
      const theirs = await seedAccount(otherUser(USER), "他们的", "bitcoin");
      await seedSnapshot(otherUser(USER), theirs.id, ago(DAY), [
        { tokenId: BTC, amount: 1, usdValue: 999 },
      ]);

      const exit = await callExit(USER, handleGetAccountHistory({ accountId: theirs.id }));

      expect(exit._tag).toBe("Failure");
    });
  });
});
