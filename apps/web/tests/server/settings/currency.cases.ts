import { Oracle } from "@folio/oracle";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleGetCurrencyPreference } from "@/lib/server/preferences/currency";
import { displayRate as rateOf } from "@/lib/server/preferences/fx";
import { runEffect } from "@/lib/server/runtime";
import { dbFor, oracleDbFor } from "../_kit/db-effect";
import { consumeJob } from "../_kit/queue";
import { call } from "../_kit/run";
import { seedAccount, seedSnapshot } from "../_kit/seed";
import { freshUser } from "../_kit/user";

describe("settings/currency", () => {
  // App-level wiring of display-currency rates against a real database: the risk is the per-user cache
  // really being written and read back, which an in-memory fake can't show. Runs via `runEffect`, the server fn entry.
  // The upstream is always stubbed, recording calls so assertions can count outbound requests.

  const displayRate = (userId: string, code: string) =>
    runEffect(() => rateOf(code))({ data: undefined, context: { userId } });

  // The only writer of rates is the `fx` job; run it through the production runner and expect it done
  // (also when the upstream is down: the reference layer degrades itself instead of retrying).
  const warmFx = async (userId: string): Promise<void> => {
    expect((await consumeJob({ kind: "fx", userId })).outcome).toBe("done");
  };

  const USER = "user-fx";
  const OTHER = "user-fx-other";

  // The upstream endpoint is BTC-based: value = how much of the currency 1 BTC is worth.
  // usdPerUnit(EUR) = 100000 / 92000 ~ 1.087; KRW is deliberately absent (the "not covered upstream" case).
  const RATES = {
    rates: {
      btc: { value: 1, type: "crypto" },
      usd: { value: 100000, type: "fiat" },
      eur: { value: 92000, type: "fiat" },
      jpy: { value: 15000000, type: "fiat" },
    },
  };

  let outbound: string[] = [];

  beforeEach(async () => {
    await freshUser(USER);
    outbound = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      outbound.push(String(input));
      return new Response(JSON.stringify(RATES), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  describe("USD", () => {
    it("constant 1, and no outbound call at all", async () => {
      expect(await displayRate(USER, "USD")).toBe(1);
      expect(outbound).toEqual([]);
    });
  });

  describe("after warming (rates are refreshed only by the queue's fx job)", () => {
    it("after the fx job warms -> rate readable, the read makes zero outbound calls", async () => {
      await warmFx(USER);
      outbound = [];
      expect(await displayRate(USER, "EUR")).toBeCloseTo(100000 / 92000, 6);
      expect(outbound).toEqual([]);
    });

    // Both users exist and each has a cache; the one never warmed can't read the other's.
    it("per-user isolation: another user never warmed -> gets nothing, no outbound call", async () => {
      await freshUser(OTHER);
      await warmFx(USER);
      outbound = [];
      expect(await displayRate(OTHER, "EUR")).toBeUndefined();
      expect(outbound).toEqual([]);
    });
  });

  describe("when no rate is available", () => {
    it("upstream down -> fx job still done (reference layer degrades), read is undefined, does not throw", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        throw new Error("network down");
      });
      await warmFx(USER);
      expect(await displayRate(USER, "EUR")).toBeUndefined();
    });

    it("upstream returns a bad response (usd base missing) -> same undefined, no throw", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(JSON.stringify({ rates: { eur: { value: 1 } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      await warmFx(USER);
      expect(await displayRate(USER, "EUR")).toBeUndefined();
    });
  });

  // `getCurrencyPreference`: the code arrives as a parameter from the browser; this is "validate code -> ask rate -> shape" on a real database.
  describe("getCurrencyPreference", () => {
    const preferenceOf = (userId: string, code: string) =>
      runEffect(handleGetCurrencyPreference)({ data: { code }, context: { userId } });

    it("supported currency + rate available -> that currency and its rate", async () => {
      await warmFx(USER);
      const pref = await preferenceOf(USER, "EUR");
      expect(pref.currency.code).toBe("EUR");
      expect(pref.rate).toBeCloseTo(100000 / 92000, 6);
    });

    it('rate unavailable -> falls back to USD overall (not "EUR at 1")', async () => {
      await warmFx(USER);
      const pref = await preferenceOf(USER, "KRW");
      expect(pref).toMatchObject({ currency: { code: "USD" }, rate: 1 });
    });

    it("unrecognized code -> treated as USD, and no outbound call (the code is user-editable input)", async () => {
      const pref = await preferenceOf(USER, "DOGE");
      expect(pref).toMatchObject({ currency: { code: "USD" }, rate: 1 });
      expect(outbound).toEqual([]);
    });
  });

  // A crypto display currency converts at the price the coin's holdings are valued at, so N BTC reads ₿N;
  // the fx quote (here 1 BTC = $100,000) is a second, different price and must not be used while one is held.
  describe("crypto display currency", () => {
    const mintBtc = async (marketPrice: number): Promise<string> => {
      const ids = await call(
        USER,
        Effect.flatMap(Oracle, (o) =>
          o.tokens.mint([{ ref: "coingecko/issued:bitcoin", seed: { symbol: "BTC" } }]),
        ),
      );
      const btc = ids.get("coingecko/issued:bitcoin") as string;
      await oracleDbFor(USER).tokenPrices.put(
        [{ tokenId: btc, unitPrice: marketPrice, asOf: Date.now() }],
        60 * 60_000,
      );
      return btc;
    };
    const holdBtc = async () => {
      const btc = await mintBtc(66_000);
      // An exchange quoting its own BTC at 70,000.
      const venue = await seedAccount(USER, "venue", "binance");
      await seedSnapshot(USER, venue.id, Date.now(), [
        { tokenId: btc, amount: 3, usdValue: 210_000, selfPrice: 70_000 },
      ]);
    };

    it("held: the rate is the price that values the holding in each valuation mode, not the fx quote", async () => {
      await warmFx(USER);
      await holdBtc();
      // Own price first: 3 BTC are worth 210,000, so ₿1 = 70,000 and they read ₿3.
      expect(await displayRate(USER, "BTC")).toBe(70_000);
      await dbFor(USER).settings.update({ valuationMode: "source-first" });
      // Market price for everything: 3 × 66,000, ₿1 = 66,000.
      expect(await displayRate(USER, "BTC")).toBe(66_000);
    });

    it("coin known but not held: its market price; unknown coin: the fx quote", async () => {
      await warmFx(USER);
      expect(await displayRate(USER, "BTC")).toBe(100_000);
      await mintBtc(66_000);
      expect(await displayRate(USER, "BTC")).toBe(66_000);
    });
  });
});
