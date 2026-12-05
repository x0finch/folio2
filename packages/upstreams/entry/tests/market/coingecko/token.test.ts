import { Namer } from "@folio/oracle-basic/ports";
import { FxUpstream, PlatformUpstream, TokenUpstream } from "@folio/upstream-basic/ports";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetPlatform, MarketCoin } from "../../../src/market/coingecko/api";
import {
  IDS_PER_REQUEST,
  MARKETS_PER_PAGE,
  ID as UPSTREAM_ID,
} from "../../../src/market/coingecko/constants";
import { fetchRatesEffect } from "../../../src/market/coingecko/fx";
import { coinGeckoUpstreamLayers } from "../../../src/market/coingecko/layers";
import { fetchChainsEffect } from "../../../src/market/coingecko/platform";
import { makeTokenEffects } from "../../../src/market/coingecko/token";
import { coingecko } from "../../../src/market/coingecko/upstream";
import { runClient } from "../../../src/runtime/testing";
import assetPlatforms from "./fixtures/asset-platforms.json" with { type: "json" };
import { type Call, failing, routed, run, type Stub, stubbing } from "./harness";

// Chains parse.ts / ref-index.ts into the real upstream: pagination and chain-id translation.
// Stubs the `HttpClient` service so the endpoint and params the adapter asked for are pinned.

const PLATFORMS = assetPlatforms as AssetPlatform[];

// Fresh implementation per case.
const impl = () => makeTokenEffects();

const marketRow = (id: string, rank: number): MarketCoin =>
  ({
    id,
    symbol: id.slice(0, 4),
    name: id,
    current_price: 1,
    market_cap_rank: rank,
  }) as MarketCoin;

// Page n: coin ids are offset per page; otherwise both pages return the same coins and dedupe would look no different from no dedupe.
const page = (count: number, pageNo = 1) =>
  Array.from({ length: count }, (_, i) => {
    const at = (pageNo - 1) * MARKETS_PER_PAGE + i;
    return marketRow(`coin-${at}`, at + 1);
  }) as MarketCoin[];

describe("port layer", () => {
  // The assembly point only imports this layer, so it must be exercised once: `R = never` and `id` is this adapter's constant
  // (used by the service as the ref namer). The layer brings its own real HTTP client, which reads the global `fetch` per call,
  // so the global is spied on instead of providing a fake client.
  it("methods obtained via the layer still reach the network (wiring intact)", async () => {
    const hits: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      hits.push(String(input instanceof Request ? input.url : input));
      return Response.json([marketRow("bitcoin", 1)]);
    });
    const stub = routed({});
    const rows = await runClient(
      stub.http,
      Effect.flatMap(TokenUpstream, (u) => u.fetchMarkets({ topN: 1 })).pipe(
        Effect.provide(coinGeckoUpstreamLayers({}).token),
      ),
      "none",
    ).finally(() => vi.restoreAllMocks());
    expect(rows.map((r) => r.ref)).toEqual(["coingecko/issued:bitcoin"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain("/coins/markets");
  });
});

describe("fetchMarkets pagination", () => {
  it("topN across pages: fetches page by page, increasing page numbers, trims to topN", async () => {
    let n = 0;
    const stub = routed({ "/coins/markets": () => page(MARKETS_PER_PAGE, ++n) });
    const rows = await run(stub, impl().fetchMarkets({ topN: MARKETS_PER_PAGE + 10 }));

    expect(stub.calls.map((c) => c.query.get("page"))).toEqual(["1", "2"]);
    expect(stub.calls[0].query.get("per_page")).toBe(String(MARKETS_PER_PAGE));
    // Two pages of 250 rows, but only 260 wanted: the excess is trimmed.
    expect(rows).toHaveLength(MARKETS_PER_PAGE + 10);
  });

  // Fewer coins than requested: a short page means no next page; asking again only wastes a 429 chance.
  it("upstream returns less than a page: stops early, no next page", async () => {
    const stub = routed({ "/coins/markets": () => page(3) });
    const rows = await run(stub, impl().fetchMarkets({ topN: MARKETS_PER_PAGE * 3 }));

    expect(stub.calls).toHaveLength(1);
    expect(rows).toHaveLength(3);
  });

  it("topN below one page still asks once (never zero pages)", async () => {
    const stub = routed({ "/coins/markets": () => page(1) });
    await run(stub, impl().fetchMarkets({ topN: 0 }));
    expect(stub.calls).toHaveLength(1);
  });
});

// Pages come from different snapshots, so a coin can repeat across pages; pages must be deduped when stitched.
describe("fetchMarkets duplicates across pages (pages from different snapshots)", () => {
  // The last coin of page 1 reappears inside page 2, ranked lower there (the market moved between the two reads).
  const overlapping = (pageNo: number): MarketCoin[] => {
    const rows = page(MARKETS_PER_PAGE, pageNo);
    if (pageNo === 2) rows[5] = marketRow("coin-249", 256); // same coin as end of page 1
    return rows;
  };

  const twoPages = () => {
    let n = 0;
    return routed({ "/coins/markets": () => overlapping(++n) });
  };

  it("keeps the first occurrence: it ranks higher", async () => {
    const rows = await run(twoPages(), impl().fetchMarkets({ topN: MARKETS_PER_PAGE * 2 }));

    const dup = rows.filter((r) => r.ref === `${UPSTREAM_ID}/issued:coin-249`);
    expect(dup).toHaveLength(1);
    // Page 1's copy (rank 250) is kept in its place; page 2's later copy is dropped.
    expect(rows.indexOf(dup[0])).toBe(MARKETS_PER_PAGE - 1);
    expect(rows[MARKETS_PER_PAGE + 4]?.ref).toBe(`${UPSTREAM_ID}/issued:coin-254`);
    expect(rows[MARKETS_PER_PAGE + 5]?.ref).toBe(`${UPSTREAM_ID}/issued:coin-256`);
  });

  // Dedupe leaves fewer than topN; topN means how deep to fetch, not a guaranteed count.
  it("fewer than topN after dedupe stays short, no extra page to refill", async () => {
    const stub = twoPages();
    const rows = await run(stub, impl().fetchMarkets({ topN: MARKETS_PER_PAGE * 2 }));

    expect(rows).toHaveLength(MARKETS_PER_PAGE * 2 - 1);
    expect(stub.calls).toHaveLength(2); // no page 3
  });
});

describe("refs not named by this upstream: no request", () => {
  it("prices: no coin id resolvable means no request", async () => {
    const stub = routed({ "/simple/price": {} });
    const got = await run(
      stub,
      impl().fetchPrices(["evm:1/contract:0xa0b8", "binance/issued:USDC"]),
    );
    expect(got.size).toBe(0);
    expect(stub.calls).toHaveLength(0);
  });

  // Recorded from the live API: a thinly traded coin has a null 24h change.
  it("prices: a coin with a null 24h change keeps its price and does not void the others", async () => {
    const stub = routed({
      "/simple/price": {
        ethereum: {
          usd: 1367.27,
          usd_24h_change: -14.717195462805558,
          last_updated_at: 1796435227,
        },
        snowmoon: { usd: 1.9e-6, usd_24h_change: null, last_updated_at: 1796180196 },
      },
    });
    const got = await run(
      stub,
      impl().fetchPrices(["coingecko/issued:ethereum", "coingecko/issued:snowmoon"]),
    );
    expect(got.get("coingecko/issued:ethereum")).toEqual({
      unitPrice: 1367.27,
      change24h: -14.717195462805558,
      asOf: 1796435227000,
    });
    expect(got.get("coingecko/issued:snowmoon")).toEqual({
      unitPrice: 1.9e-6,
      change24h: undefined,
      asOf: 1796180196000,
    });
  });

  it("prices: mixed refs send only those that resolve", async () => {
    const stub = routed({ "/simple/price": { "usd-coin": { usd: 1, last_updated_at: 1700 } } });
    const got = await run(
      stub,
      impl().fetchPrices(["evm:1/contract:0xa0b8", "coingecko/issued:usd-coin"]),
    );

    expect(stub.calls[0].query.get("ids")).toBe("usd-coin");
    expect(got.get("coingecko/issued:usd-coin")?.unitPrice).toBe(1);
  });

  it("history: on-chain ref yields empty, no request", async () => {
    const stub = routed({ "/market_chart/range": { prices: [] } });
    expect(await run(stub, impl().fetchPriceSeries("evm:1/contract:0xa0b8", 0, 1))).toEqual([]);
    expect(stub.calls).toHaveLength(0);
  });

  it("history: own-named ref sends range in seconds, ms rounded outward", async () => {
    const stub = routed({ "/market_chart/range": { prices: [[1700000000000, 1]] } });
    const got = await run(stub, impl().fetchPriceSeries("coingecko/issued:usd-coin", 1500, 2500));

    expect(stub.calls[0].path).toContain("/coins/usd-coin/market_chart/range");
    expect(stub.calls[0].query.get("from")).toBe("1"); // floor(1500/1000)
    expect(stub.calls[0].query.get("to")).toBe("3"); // ceil(2500/1000)
    expect(stub.calls[0].query.get("vs_currency")).toBe("usd"); // defaults to USD
    expect(got).toHaveLength(1);
  });

  // Fiat history derivation fetches BTC's price in a fiat via this same path; only vs_currency changes.
  it("history: vsCurrency is switchable; EUR is lowercased to eur upstream", async () => {
    const stub = routed({ "/market_chart/range": { prices: [[1700000000000, 92000]] } });
    await run(stub, impl().fetchPriceSeries("coingecko/issued:bitcoin", 1500, 2500, "EUR"));

    expect(stub.calls[0].path).toContain("/coins/bitcoin/market_chart/range");
    expect(stub.calls[0].query.get("vs_currency")).toBe("eur");
  });
});

// Must use `/coins/markets?ids=`, not `/simple/price`, which lacks the name/symbol/image this method exists to fetch.
describe("fetchTokens full-row lookup by id", () => {
  it("hits /coins/markets with ids named, no pagination", async () => {
    const stub = routed({
      "/coins/markets": [marketRow("usd-coin", 6), marketRow("ethereum", 2)],
    });
    const got = await run(
      stub,
      impl().fetchTokens(["coingecko/issued:usd-coin", "coingecko/issued:ethereum"]),
    );

    expect(stub.calls).toHaveLength(1); // one request, no page=2
    expect(stub.calls[0].path).toContain("/coins/markets");
    expect(stub.calls[0].query.get("ids")).toBe("usd-coin,ethereum");
    expect(stub.calls[0].query.get("price_change_percentage")).toBe("24h");
    expect(got.map((t) => t.ref)).toEqual([
      "coingecko/issued:usd-coin",
      "coingecko/issued:ethereum",
    ]);
    expect(got[0].name).toBe("usd-coin"); // name and image came back (the difference from fetchPrices)
  });

  it("no resolvable coin id: no request", async () => {
    const stub = routed({ "/coins/markets": [] });
    expect(
      await run(stub, impl().fetchTokens(["evm:1/contract:0xa0b8", "binance/issued:USDC"])),
    ).toEqual([]);
    expect(stub.calls).toHaveLength(0);
  });

  it("ids upstream does not list are absent from the result (not an error)", async () => {
    const stub = routed({ "/coins/markets": [marketRow("usd-coin", 6)] });
    const got = await run(
      stub,
      impl().fetchTokens(["coingecko/issued:usd-coin", "coingecko/issued:never-listed"]),
    );
    expect(got.map((t) => t.ref)).toEqual(["coingecko/issued:usd-coin"]);
  });
});

// Big id lists must be chunked, fetched per batch and merged; otherwise the URL exceeds the limit and CoinGecko answers 414.
describe("large id batches are chunked (avoids 414)", () => {
  const refsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => `${UPSTREAM_ID}/issued:coin-${i}`);

  // Responds dynamically from the ids in the query: each batch echoes its ids, so all n only appear if every batch merged.
  const echoingIds = (build: (ids: string[]) => unknown): Stub =>
    stubbing((call) => build((call.query.get("ids") ?? "").split(",").filter(Boolean)));

  const eachBatchWithinLimit = (calls: readonly Call[]) => {
    for (const c of calls) {
      expect((c.query.get("ids") ?? "").split(",").length).toBeLessThanOrEqual(IDS_PER_REQUEST);
    }
  };

  it("prices: ids over the batch cap split into batches, each <= cap, results merged", async () => {
    const n = IDS_PER_REQUEST * 2 + 5; // 3 batches: full, full, remainder 5
    const stub = echoingIds((ids) =>
      Object.fromEntries(ids.map((id) => [id, { usd: 1, last_updated_at: 1700 }])),
    );

    const got = await run(stub, impl().fetchPrices(refsOf(n)));

    expect(stub.calls).toHaveLength(3);
    eachBatchWithinLimit(stub.calls);
    expect(got.size).toBe(n); // every batch's prices reached the merged Map
  });

  it("full rows: chunked the same way, row count is the sum of batches", async () => {
    const n = IDS_PER_REQUEST + 1; // 2 batches
    const stub = echoingIds((ids) => ids.map((id, i) => marketRow(id, i + 1)));

    const got = await run(stub, impl().fetchTokens(refsOf(n)));

    expect(stub.calls).toHaveLength(2);
    eachBatchWithinLimit(stub.calls);
    expect(got).toHaveLength(n);
  });

  it("exactly one batch (= cap): single request, no extra split", async () => {
    const stub = routed({ "/simple/price": { "coin-0": { usd: 1, last_updated_at: 1700 } } });
    await run(stub, impl().fetchPrices(refsOf(IDS_PER_REQUEST)));
    expect(stub.calls).toHaveLength(1);
  });
});

describe("search and global mapping", () => {
  it("search passes the query through", async () => {
    const stub = routed({ "/search": { coins: [{ id: "usd-coin", symbol: "usdc" }] } });
    const got = await run(stub, impl().searchTokens("usdc"));

    expect(stub.calls[0].query.get("query")).toBe("usdc");
    expect(got[0]?.ref).toBe(`${UPSTREAM_ID}/issued:usd-coin`);
  });

  it("global mapping fetches both endpoints concurrently (catalogue + platform table)", async () => {
    const stub = routed({
      "/coins/list": [{ id: "usd-coin", symbol: "usdc", platforms: { ethereum: "0xA0B8" } }],
      "/asset_platforms": PLATFORMS,
    });
    const got = await run(stub, impl().fetchRefIndex());

    expect(stub.calls.map((c) => c.path.split("/api/v3")[1]).sort()).toEqual([
      "/asset_platforms",
      "/coins/list",
    ]);
    expect(
      stub.calls.find((c) => c.path.includes("/coins/list"))?.query.get("include_platform"),
    ).toBe("true");
    expect(got.rows).toEqual([
      { chainRef: "evm:1/contract:0xa0b8", upstreamRef: `${UPSTREAM_ID}/issued:usd-coin` },
    ]);
  });
});

describe("platform", () => {
  const ASSET_PLATFORMS = [
    {
      id: "arbitrum-one",
      chain_identifier: 42161,
      name: "Arbitrum One",
      image: { small: "https://cgk/arbitrum.jpg" },
    },
    {
      id: "solana",
      chain_identifier: null,
      name: "Solana",
      image: { small: "https://cgk/sol.jpg" },
    },
    { id: "no-image", chain_identifier: 999 }, // no name / image: degrades
  ];

  const chains = async () =>
    new Map(
      (
        await run(
          stubbing(() => ASSET_PLATFORMS),
          fetchChainsEffect,
        )
      ).map((r) => [r.key, r]),
    );

  describe("fetchChains", () => {
    it("one chain yields the short slug; with a numeric chainId also evm:<id>, same name and image", async () => {
      const byKey = await chains();

      expect(byKey.get("arbitrum-one")).toEqual({
        key: "arbitrum-one",
        name: "Arbitrum One",
        logo: "https://cgk/arbitrum.jpg",
      });
      expect(byKey.get("evm:42161")).toMatchObject({ name: "Arbitrum One" });
      expect(byKey.get("solana")).toMatchObject({ name: "Solana" });
      expect(byKey.has("evm:")).toBe(false); // null chain_identifier yields no evm key
    });

    it("falls back to the id when upstream gives no name; omits logo when no image", async () => {
      const byKey = await chains();

      expect(byKey.get("no-image")?.name).toBe("no-image");
      expect(byKey.get("no-image")?.logo).toBeUndefined();
      expect(byKey.has("evm:999")).toBe(true); // both keys still produced
    });
  });
});

describe("fx", () => {
  // Upstream is quoted against BTC: usdPerUnit(X) = usd.value / X.value.
  const RATES = {
    rates: {
      btc: { value: 1, type: "crypto" },
      usd: { value: 100000, type: "fiat" }, // 1 BTC = 100000 USD
      eur: { value: 92000, type: "fiat" }, // 1 EUR = 100000/92000 USD
      eth: { value: 40, type: "crypto" }, // 1 ETH = 2500 USD
    },
  };

  describe("fetchRates", () => {
    it("derives usdPerUnit: USD=1, EUR=usd/eur, ETH=usd/eth, BTC=usd/btc", async () => {
      const rates = await run(
        stubbing(() => RATES),
        fetchRatesEffect,
      );

      expect(rates.get("USD")).toBe(1);
      expect(rates.get("EUR")).toBeCloseTo(100000 / 92000, 6);
      expect(rates.get("ETH")).toBe(2500);
      expect(rates.get("BTC")).toBe(100000);
    });

    it("omits currencies upstream does not list (not an error)", async () => {
      const rates = await run(
        stubbing(() => RATES),
        fetchRatesEffect,
      );
      expect(rates.has("KRW")).toBe(false); // absent from this response
    });

    it("returns only whitelisted currencies; extras from upstream are dropped", async () => {
      const rates = await run(
        stubbing(() => ({ rates: { ...RATES.rates, xag: { value: 3000, type: "commodity" } } })),
        fetchRatesEffect,
      );
      expect(rates.has("XAG")).toBe(false);
    });

    it("fails when the base (usd) is missing: a broken response, not a missing currency", async () => {
      // A parse error, so not retryable: refetching yields the same bad shape.
      const err = await failing(
        stubbing(() => ({ rates: { eur: { value: 1 } } })),
        fetchRatesEffect,
      );
      expect(err._tag).toBe("UpstreamParseError");
      expect(err.cause).toBe("missing/invalid usd rate");
    });
  });

  // Base of the BTC-derived fiat history; history itself goes through PriceUpstream.fetchPriceSeries.
  describe("btcRef", () => {
    it("btcRef = coingecko/issued:bitcoin, same key as the token side's BTC history (reusable)", async () => {
      const ref = await runClient(
        stubbing(() => ({})).http,
        Effect.map(FxUpstream, (u) => u.btcRef).pipe(
          Effect.provide(coinGeckoUpstreamLayers({}).fx),
        ),
        "none",
      );
      expect(ref).toBe("coingecko/issued:bitcoin");
    });
  });
});

describe("layers", () => {
  const countConnects = () => vi.spyOn(coingecko, "connect");

  // Resolving all four proves the graph builds and each slot holds the right port.
  const idsFrom = (layer: Layer.Layer<TokenUpstream | FxUpstream | PlatformUpstream | Namer>) =>
    runClient(
      routed({}).http,
      Effect.all([TokenUpstream, FxUpstream, PlatformUpstream, Namer]).pipe(
        Effect.map((ports) => ports.map((p) => p.id)),
        Effect.provide(layer),
      ),
      "none",
    );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("coinGeckoUpstreamLayers", () => {
    it("three ports share one connection per construction", async () => {
      const connects = countConnects();
      const cg = coinGeckoUpstreamLayers({ COINGECKO_API_KEY: "k" });

      const ids = await idsFrom(Layer.mergeAll(cg.token, cg.fx, cg.platform, cg.namer));

      expect(ids).toEqual(["coingecko", "coingecko", "coingecko", "coingecko"]);
      expect(connects).toHaveBeenCalledTimes(1);
    });
  });
});
