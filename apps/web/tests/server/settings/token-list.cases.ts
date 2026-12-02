import { beforeEach, describe, expect, it } from "vitest";
import { handleListTokenCatalogue } from "@/lib/server/tokens/catalogue";
import { handleGetTokenEnrichment } from "@/lib/server/tokens/enrichment";
import { handleListTokens } from "@/lib/server/tokens/list";
import { handleListFiatOptions } from "@/lib/server/tokens/list-fiat-options";
import { countRows } from "../_kit/db";
import { oracleDbFor } from "../_kit/db-effect";
import { blockOutbound, json, stubOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { freshUser } from "../_kit/user";

describe("tokens/list", () => {
  // The most important thing here is that clicking a candidate creates no row: picking a coin is a read, so browsing ten candidates
  // must not leave ten junk rows. The upstream is stubbed with fixed answers; both endpoints' results are user-independent (no userId in the shared cache key).
  const USER = "h-tok-list";

  // CoinGecko answers with its own image CDN URLs; those must never reach the browser.
  const BTC_IMAGE = "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png";
  const ETH_IMAGE = "https://coin-images.coingecko.com/coins/images/279/large/ethereum.png";
  const MARKETS = [
    {
      id: "bitcoin",
      symbol: "btc",
      name: "Bitcoin",
      image: BTC_IMAGE,
      current_price: 50_000,
      market_cap_rank: 1,
    },
    {
      id: "ethereum",
      symbol: "eth",
      name: "Ethereum",
      image: ETH_IMAGE,
      current_price: 3_000,
      market_cap_rank: 2,
    },
  ];
  const SEARCH = {
    coins: [
      {
        id: "bitcoin",
        symbol: "btc",
        name: "Bitcoin",
        market_cap_rank: 1,
        thumb: BTC_IMAGE.replace("large", "thumb"),
        large: BTC_IMAGE,
      },
    ],
  };
  const ABSOLUTE_URL = /\b[a-z][a-z0-9+.-]*:\/\//i;

  beforeEach(async () => {
    await freshUser(USER);
  });

  describe("listTokenCatalogue", () => {
    it("returns a batch of popular coins, each with a symbol and display name", async () => {
      stubOutbound([["/coins/markets", () => json(MARKETS)]]);

      const out = await call(USER, handleListTokenCatalogue());

      expect(out.length).toBeGreaterThan(0);
      expect(out[0].symbol).toBeTruthy();
      expect(out[0].name).toBeTruthy();
    });

    it("clicking creates no row -- the token row count is unchanged after the call", async () => {
      stubOutbound([["/coins/markets", () => json(MARKETS)]]);
      const before = await countRows("tokens", USER);

      await call(USER, handleListTokenCatalogue());

      expect(await countRows("tokens", USER)).toBe(before);
    });

    it("upstream down but the process cache has it -> returns the cached copy, no error", async () => {
      stubOutbound([["/coins/markets", () => json(MARKETS)]]);
      const warm = await call(USER, handleListTokenCatalogue());
      expect(warm.length).toBeGreaterThan(0);

      stubOutbound([["/coins/markets", () => json({ error: "boom" }, 500)]]);
      const out = await call(USER, handleListTokenCatalogue());

      expect(out).toEqual(warm);
    });
  });

  describe("no third-party image URL reaches the browser", () => {
    it("catalogue rows carry our proxy path for their logo, never the upstream's URL", async () => {
      stubOutbound([["/coins/markets", () => json(MARKETS)]]);

      const out = await call(USER, handleListTokenCatalogue());

      expect(JSON.stringify(out)).not.toMatch(ABSOLUTE_URL);
      expect(out.find((o) => o.symbol === "btc")?.logo).toMatch(/^\/api\/logo\/ticket\/[\w%-]+$/);
    });

    it("search results carry our proxy path for their logo, never the upstream's URL", async () => {
      stubOutbound([["/search", () => json(SEARCH)]]);

      const out = await call(USER, handleListTokens({ query: "logo-proxy keyword" }));

      expect(JSON.stringify(out)).not.toMatch(ABSOLUTE_URL);
      expect(out[0]?.logo).toMatch(/^\/api\/logo\/ticket\/[\w%-]+$/);
    });

    it("fiat options and the token enrichment carry no absolute URL either", async () => {
      stubOutbound([["/exchange_rates", () => json({ rates: {} })]]);
      const id = await oracleDbFor(USER).tokens.create(
        { symbol: "BTC", providerLogo: BTC_IMAGE },
        [],
      );

      const fiat = await call(USER, handleListFiatOptions({ locale: "en" }));
      const enrichment = await call(USER, handleGetTokenEnrichment());

      expect(JSON.stringify(fiat)).not.toMatch(ABSOLUTE_URL);
      expect(JSON.stringify(enrichment)).not.toMatch(ABSOLUTE_URL);
      // Only whether a logo exists; the browser builds the proxy path from the id.
      expect(enrichment.enriched[0]?.[1]).toMatchObject({ id, hasLogo: true });
    });
  });

  describe("listTokens (long-tail search)", () => {
    it("search btc -> Bitcoin is in the results", async () => {
      stubOutbound([["/search", () => json(SEARCH)]]);

      const out = await call(USER, handleListTokens({ query: "btc" }));

      expect(out.map((o) => o.symbol.toLowerCase())).toContain("btc");
    });

    it("empty query / whitespace only -> returns empty with no outbound call", async () => {
      // `blockOutbound` makes any outbound call throw, so not throwing proves none was made; asserting calls is empty too
      // makes a failure name the URL that was hit.
      const outbound = blockOutbound();

      expect(await call(USER, handleListTokens({ query: "" }))).toEqual([]);
      expect(await call(USER, handleListTokens({ query: "   " }))).toEqual([]);
      expect(outbound.calls).toEqual([]);
    });

    it("clicking creates no row -- ten searches leave no junk row", async () => {
      stubOutbound([["/search", () => json(SEARCH)]]);
      const before = await countRows("tokens", USER);

      for (const q of [
        "b",
        "bt",
        "btc",
        "btc ",
        "bitc",
        "bitco",
        "bitcoi",
        "bitcoin",
        "btcx",
        "x",
      ]) {
        await call(USER, handleListTokens({ query: q }));
      }

      expect(await countRows("tokens", USER)).toBe(before);
    });

    it("special characters in the query -> don't break the upstream URL (what's sent is encoded)", async () => {
      const outbound = stubOutbound([["/search", () => json({ coins: [] })]]);

      await call(USER, handleListTokens({ query: "a&b=c?d#e" }));

      expect(outbound.calls).toHaveLength(1);
      expect(outbound.calls[0]).not.toContain("a&b=c?d#e");
      expect(outbound.calls[0]).toContain("a%26b");
    });

    it("the same search again (any user) -> answered from the process cache: one upstream call, same rows", async () => {
      // A keyword no other case uses, so the first call is a real miss.
      const outbound = stubOutbound([["/search", () => json(SEARCH)]]);

      const first = await call(USER, handleListTokens({ query: "cached-once keyword" }));
      await freshUser(`${USER}-2`);
      const again = await call(`${USER}-2`, handleListTokens({ query: "cached-once keyword" }));

      expect(outbound.calls).toHaveLength(1);
      expect(again).toEqual(first);
    });

    it("upstream down and no cache (fresh keyword) -> explicit failure, not a silently partial result", async () => {
      // Use a keyword never searched, or it would hit the cache left by the previous case and miss the cold-start half.
      stubOutbound([["/search", () => json({ error: "boom" }, 500)]]);

      await expect(
        call(USER, handleListTokens({ query: "cold-start-only keyword" })),
      ).rejects.toThrow();
    });
  });
});
