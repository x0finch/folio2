import { beforeEach, describe, expect, it } from "vitest";
import { handleListTokens } from "@/lib/server/tokens/list";
import { handleListFiatOptions } from "@/lib/server/tokens/list-fiat-options";
import { handleGetTokenPrice } from "@/lib/server/tokens/price";
import { handleRefreshTokenPrices } from "@/lib/server/tokens/refresh-prices";
import { countRows } from "../_kit/db";
import { json, stubOutbound } from "../_kit/outbound";
import { consumeJob } from "../_kit/queue";
import { call } from "../_kit/run";
import { freshUser } from "../_kit/user";

describe("tokens/price", () => {
  // The ticket comes from search results, matching the user's real path (search, click, then price) and avoiding a hand-forged ticket
  // whose encoding may have changed.
  const USER = "h-tok-price";

  const SEARCH = { coins: [{ id: "bitcoin", symbol: "btc", name: "Bitcoin", market_cap_rank: 1 }] };
  const PRICE = { bitcoin: { usd: 50_000, usd_24h_change: 2.5, last_updated_at: 1_700_000_000 } };

  const ticketOfBtc = async () => {
    stubOutbound([["/search", () => json(SEARCH)]]);
    const [first] = await call(USER, handleListTokens({ query: `btc-${crypto.randomUUID()}` }));
    return first.ticket;
  };

  beforeEach(async () => {
    await freshUser(USER);
  });

  describe("getTokenPrice", () => {
    it("a known token's ticket -> gets unit price, change and fetch time", async () => {
      const ticket = await ticketOfBtc();
      stubOutbound([["/simple/price", () => json(PRICE)]]);

      const out = await call(USER, handleGetTokenPrice({ ticket }));

      expect(out?.unitPrice).toBe(50_000);
      expect(out?.change24h).toBeCloseTo(2.5, 6);
      expect(out?.asOf).toBeTruthy();
    });

    it("a fiat ticket -> priced from the FX rate, no 24h change", async () => {
      // 1 BTC = 100000 USD = 80000 EUR, so 1 EUR = 1.25 USD.
      const rates = {
        rates: {
          btc: { value: 1, type: "crypto" },
          usd: { value: 100000, type: "fiat" },
          eur: { value: 80000, type: "fiat" },
        },
      };
      stubOutbound([["/exchange_rates", () => json(rates)]]);
      await consumeJob({ kind: "fx", userId: USER });
      const options = await call(USER, handleListFiatOptions({ locale: "en" }));
      const eur = options.find((o) => o.symbol === "EUR");

      const out = await call(USER, handleGetTokenPrice({ ticket: eur!.ticket }));

      expect(out?.unitPrice).toBeCloseTo(1.25, 9);
      expect(out?.change24h).toBeNull();
    });

    it("upstream has no price for the coin -> returns null, not 0", async () => {
      // 0 would read as "this coin is worthless" when the truth is "we don't know".
      const ticket = await ticketOfBtc();
      stubOutbound([["/simple/price", () => json({})]]);

      expect(await call(USER, handleGetTokenPrice({ ticket }))).toBeNull();
    });

    it("clicking creates no row -- fetching a price must not persist a token row", async () => {
      const ticket = await ticketOfBtc();
      stubOutbound([["/simple/price", () => json(PRICE)]]);
      const before = await countRows("tokens", USER);

      await call(USER, handleGetTokenPrice({ ticket }));

      expect(await countRows("tokens", USER)).toBe(before);
    });

    it("forged / undecodable ticket -> never sent upstream", async () => {
      const outbound = stubOutbound([["/simple/price", () => json(PRICE)]]);

      const out = await call(USER, handleGetTokenPrice({ ticket: "not a ticket" })).catch(
        () => null,
      );

      expect(out).toBeNull();
      expect(outbound.calls).toEqual([]);
    });
  });
});

describe("tokens/refresh-prices", () => {
  const USER = "h-tok-refresh";

  const SEARCH = {
    coins: [
      { id: "bitcoin", symbol: "btc", name: "Bitcoin", market_cap_rank: 1 },
      { id: "ethereum", symbol: "eth", name: "Ethereum", market_cap_rank: 2 },
    ],
  };
  const PRICE = {
    bitcoin: { usd: 50_000, usd_24h_change: 1, last_updated_at: 1_700_000_000 },
    ethereum: { usd: 3_000, usd_24h_change: -2, last_updated_at: 1_700_000_000 },
  };

  const tickets = async () => {
    stubOutbound([["/search", () => json(SEARCH)]]);
    const out = await call(USER, handleListTokens({ query: `q-${crypto.randomUUID()}` }));
    return out.map((o) => o.ticket);
  };

  beforeEach(async () => {
    await freshUser(USER);
  });

  describe("refreshTokenPrices", () => {
    it("the same ticket passed ten times -> computed once, not ten requests", async () => {
      const [btc] = await tickets();
      const outbound = stubOutbound([["/simple/price", () => json(PRICE)]]);

      await call(
        USER,
        handleRefreshTokenPrices({ tickets: Array.from({ length: 10 }, () => btc) }),
      );

      expect(outbound.calls).toHaveLength(1);
    });
  });
});
