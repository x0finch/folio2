import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { readTabStrip } from "../_kit/run";
import { seedAccount, seedSnapshot } from "../_kit/seed";
import { freshUser, otherUser } from "../_kit/user";

describe("portfolio/tabs", () => {
  const USER = "h-pf-tabs";

  let NOW = 0;

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
    NOW = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("home tab strip", () => {
    it("two pins → both in the strip with resolved names", async () => {
      const pf = await db(USER).portfolios.ensureDefault();
      const acc = await seedAccount(USER, "我的钱包", "bitcoin");
      await db(USER).portfolios.assignAccount(acc.id, pf.id);
      const tag = await db(USER).tags.create({ portfolioId: pf.id, name: "长期" });
      await db(USER).tabPins.create({ kind: "tag", tagId: tag.id });
      await db(USER).tabPins.create({ kind: "account", accountId: acc.id });

      const strip = await readTabStrip(USER, {});

      expect(strip.pins.map((p) => p.name).sort()).toEqual(["我的钱包", "长期"]);
    });

    it("other portfolios' pins are excluded (one of each kind)", async () => {
      const def = await db(USER).portfolios.ensureDefault();
      const watch = await db(USER).portfolios.create({ name: "Watch" });
      const mine = await seedAccount(USER, "自己的", "bitcoin");
      const watched = await seedAccount(USER, "只看看", "binance");
      await db(USER).portfolios.assignAccount(mine.id, def.id);
      await db(USER).portfolios.assignAccount(watched.id, watch.id);
      const defTag = await db(USER).tags.create({ portfolioId: def.id, name: "长期" });
      await db(USER).tabPins.create({ kind: "tag", tagId: defTag.id });
      await db(USER).tabPins.create({ kind: "account", accountId: mine.id });
      await db(USER).tabPins.create({ kind: "connector", connectorId: "bitcoin" });

      expect(
        (await readTabStrip(USER, { portfolioId: def.id })).pins.map((p) => p.kind).length,
      ).toBe(3);
      expect((await readTabStrip(USER, { portfolioId: watch.id })).pins).toEqual([]);
    });

    it("connector pin shows in every portfolio that has that connector", async () => {
      const def = await db(USER).portfolios.ensureDefault();
      const watch = await db(USER).portfolios.create({ name: "Watch" });
      const a = await seedAccount(USER, "甲", "binance");
      const b = await seedAccount(USER, "乙", "binance");
      await db(USER).portfolios.assignAccount(a.id, def.id);
      await db(USER).portfolios.assignAccount(b.id, watch.id);
      await db(USER).tabPins.create({ kind: "connector", connectorId: "binance" });

      for (const pf of [def.id, watch.id]) {
        expect((await readTabStrip(USER, { portfolioId: pf })).pins).toHaveLength(1);
      }
    });

    it("perp position → hasPerps; DeFi position → hasDefi", async () => {
      const acc = await seedAccount(USER, "永续", "hyperliquid");
      await seedSnapshot(USER, acc.id, NOW, [
        {
          tokenId: "token-perp",
          amount: 1,
          usdValue: 100,
          kind: "perp_equity",
          meta: { withdrawable: 60, totalMarginUsed: 40, totalNtlPos: 400 },
        },
        {
          tokenId: "token-defi",
          amount: 1,
          usdValue: 200,
          kind: "defi",
          meta: { protocol: "aave", protocolName: "Aave" },
        },
      ]);

      const strip = await readTabStrip(USER, {});

      expect(strip.hasAccounts).toBe(true);
      expect(strip.hasPerps).toBe(true);
      expect(strip.hasDefi).toBe(true);
    });

    it("switching portfolio → previous portfolio's holdings don't carry over", async () => {
      const def = await db(USER).portfolios.ensureDefault();
      const other = await db(USER).portfolios.create({ name: "另一个" });
      const acc = await seedAccount(USER, "甲", "hyperliquid");
      await db(USER).portfolios.assignAccount(acc.id, def.id);
      await seedSnapshot(USER, acc.id, NOW, [
        {
          tokenId: "token-perp",
          amount: 1,
          usdValue: 100,
          kind: "perp_equity",
          meta: { withdrawable: 60, totalMarginUsed: 40, totalNtlPos: 400 },
        },
      ]);

      const strip = await readTabStrip(USER, { portfolioId: other.id });

      expect(strip.hasAccounts).toBe(false);
      expect(strip.hasPerps).toBe(false);
      expect(strip.hasDefi).toBe(false);
    });

    it("other users' pins aren't in my strip", async () => {
      await db(otherUser(USER)).tabPins.create({ kind: "connector", connectorId: "bitcoin" });

      expect((await readTabStrip(USER, {})).pins).toEqual([]);
    });
  });
});
