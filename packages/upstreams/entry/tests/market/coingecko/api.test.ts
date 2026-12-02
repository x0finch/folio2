import type { UpstreamError } from "@folio/upstream-basic";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  assetPlatforms,
  type CoinGeckoCall,
  coinsList,
  coinsMarkets,
  exchangeRates,
  marketChartRange,
  simplePrice,
} from "../../../src/market/coingecko/api";
import {
  CG_BASE_FREE,
  CG_BASE_PRO,
  HEADER_DEMO,
  HEADER_PRO,
  MARKETS_PER_PAGE,
  RETRY_MAX_WAIT_MS,
  USER_AGENT,
} from "../../../src/market/coingecko/constants";
import { makeTokenEffects } from "../../../src/market/coingecko/token";
import { coingecko } from "../../../src/market/coingecko/upstream";
import type { Outbound } from "../../../src/runtime/http";
import {
  type HttpStub,
  httpStub,
  jsonResponse as json,
  runClient,
} from "../../../src/runtime/testing";
import { run, runDriven, type Stub, stubbing } from "./harness";

type Env = Readonly<Record<string, string>>;

const stub = (reply: (url: URL) => Response | Promise<Response>) =>
  httpStub((request) => reply(request.url));

const withCall = <A, E>(
  http: HttpStub,
  use: (call: CoinGeckoCall) => Effect.Effect<A, E, Outbound>,
  env: Env = {},
): Promise<A> => runClient(http, Effect.flatMap(coingecko.connect(env), use));

const failing = (
  http: HttpStub,
  use: (call: CoinGeckoCall) => Effect.Effect<unknown, UpstreamError, Outbound>,
  env: Env = {},
): Promise<UpstreamError> => withCall(http, (call) => Effect.flip(use(call)), env);

describe("tiers: the key decides base, headers and quota", () => {
  it("no key: free base, no key header", async () => {
    const http = stub(() => json([]));
    await withCall(http, assetPlatforms);
    expect(`${http.calls[0].request.url.origin}/api/v3`).toBe(CG_BASE_FREE);
    const h = http.calls[0].request.headers;
    expect(h[HEADER_DEMO]).toBeUndefined();
    expect(h[HEADER_PRO]).toBeUndefined();
  });

  it("demo key: free base, demo header", async () => {
    const http = stub(() => json([]));
    await withCall(http, assetPlatforms, { COINGECKO_API_KEY: "k1" });
    expect(`${http.calls[0].request.url.origin}/api/v3`).toBe(CG_BASE_FREE);
    expect(http.calls[0].request.headers[HEADER_DEMO]).toBe("k1");
  });

  it("pro key: pro base + pro header only", async () => {
    const http = stub(() => json([]));
    await withCall(http, assetPlatforms, { COINGECKO_PRO_API_KEY: "k1", COINGECKO_API_KEY: "k2" });
    expect(`${http.calls[0].request.url.origin}/api/v3`).toBe(CG_BASE_PRO);
    const h = http.calls[0].request.headers;
    expect(h[HEADER_PRO]).toBe("k1");
    expect(h[HEADER_DEMO]).toBeUndefined();
  });

  it("must send a User-Agent (CGK's WAF answers 403 without one)", async () => {
    const http = stub(() => json([]));
    await withCall(http, assetPlatforms);
    expect(http.calls[0].request.headers["user-agent"]).toBe(USER_AGENT);
  });

  it("the base override wins for every tier; empty counts as unset", async () => {
    const http = stub(() => json([]));
    const base = "http://localhost:3099/cg";
    await withCall(http, assetPlatforms, { COINGECKO_API_BASE: ` ${base} ` });
    await withCall(http, assetPlatforms, { COINGECKO_API_BASE: base, COINGECKO_PRO_API_KEY: "k" });
    await withCall(http, assetPlatforms, { COINGECKO_API_BASE: "  ", COINGECKO_API_KEY: "" });
    expect(http.calls.map((c) => c.request.url.href)).toEqual([
      `${base}/asset_platforms`,
      `${base}/asset_platforms`,
      `${CG_BASE_FREE}/asset_platforms`,
    ]);
    expect(http.calls[2].request.headers[HEADER_DEMO]).toBeUndefined();
  });
});

describe("endpoints", () => {
  it("coinsList sends include_platform", async () => {
    const http = stub(() => json([{ id: "bitcoin" }]));
    const rows = await withCall(http, coinsList);
    expect(http.calls[0].request.url.pathname).toBe("/api/v3/coins/list");
    expect(http.calls[0].request.url.searchParams.get("include_platform")).toBe("true");
    expect(rows).toEqual([{ id: "bitcoin" }]);
  });

  it("coinsMarkets: array params joined by commas, undefined keys left out", async () => {
    const http = stub(() => json([]));
    await withCall(http, (call) => coinsMarkets(call, { vsCurrency: "usd", ids: ["btc", "eth"] }));
    const query = http.calls[0].request.url.searchParams;
    expect(query.get("vs_currency")).toBe("usd");
    expect(query.get("ids")).toBe("btc,eth");
    expect(query.has("order")).toBe(false);
    expect(query.has("page")).toBe(false);
  });

  it("simplePrice: a boolean flag not passed is not sent, rather than false", async () => {
    const off = stub(() => json({ bitcoin: { usd: 1 } }));
    await withCall(off, (call) => simplePrice(call, { ids: ["bitcoin"], vsCurrencies: ["usd"] }));
    expect(off.calls[0].request.url.searchParams.has("include_24hr_change")).toBe(false);

    const on = stub(() => json({ bitcoin: { usd: 1 } }));
    await withCall(on, (call) =>
      simplePrice(call, { ids: ["bitcoin"], vsCurrencies: ["usd"], include24hrChange: true }),
    );
    expect(on.calls[0].request.url.searchParams.get("include_24hr_change")).toBe("true");
  });

  it("marketChartRange: the output is the prices column", async () => {
    const http = stub(() => json({ prices: [[1, 2]], market_caps: [], total_volumes: [] }));
    const prices = await withCall(http, (call) =>
      marketChartRange(call, { id: "bitcoin", vsCurrency: "usd", fromSec: 1, toSec: 2 }),
    );
    expect(prices).toEqual([[1, 2]]);
    expect(http.calls[0].request.url.pathname).toBe("/api/v3/coins/bitcoin/market_chart/range");
  });
});

describe("shape check", () => {
  it("a list endpoint returning a non-array gives parse", async () => {
    const err = await failing(
      stub(() => json({ error: "rate limited" })),
      coinsList,
    );
    expect(err._tag).toBe("UpstreamParseError");
    expect(err.where).toBe("/api/v3/coins/list");
  });

  it("an object endpoint returning a non-object gives parse", async () => {
    expect(
      (
        await failing(
          stub(() => json("nope")),
          exchangeRates,
        )
      )._tag,
    ).toBe("UpstreamParseError");
  });

  it("market_chart/range missing prices gives parse", async () => {
    const err = await failing(
      stub(() => json({ market_caps: [] })),
      (call) => marketChartRange(call, { id: "bitcoin", vsCurrency: "usd", fromSec: 1, toSec: 2 }),
    );
    expect(err._tag).toBe("UpstreamParseError");
  });
});

describe("rate limiting", () => {
  // Burst 2: keyless 10/min refills a slot every 6s, so the 3rd request waits 6s.
  const settledAfter = (ms: number, env: Env = {}) =>
    runClient(
      stub(() => json([])),
      Effect.gen(function* () {
        const call = yield* coingecko.connect(env);
        const fiber = yield* Effect.forkChild(
          Effect.all([1, 2, 3].map(() => Effect.orDie(assetPlatforms(call)))),
        );
        yield* TestClock.adjust(Duration.millis(ms));
        // The fake egress is a `Promise`, which TestClock does not govern: drain a few microtask turns.
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        return (yield* Effect.sync(() => fiber.pollUnsafe())) !== undefined;
      }),
    );

  it("the request beyond the burst waits", async () => {
    expect(await settledAfter(5_999)).toBe(false);
    expect(await settledAfter(6_000)).toBe(true);
  });

  it("a demo key has far more quota (80/min: the 3rd waits 750ms, not 6s)", async () => {
    expect(await settledAfter(749, { COINGECKO_API_KEY: "k1" })).toBe(false);
    expect(await settledAfter(750, { COINGECKO_API_KEY: "k1" })).toBe(true);
  });

  it("a pro key more still (400/min: the 3rd waits 150ms)", async () => {
    expect(await settledAfter(149, { COINGECKO_PRO_API_KEY: "k1" })).toBe(false);
    expect(await settledAfter(150, { COINGECKO_PRO_API_KEY: "k1" })).toBe(true);
  });
});

describe("error classification", () => {
  const failWith = (init: ResponseInit) =>
    failing(
      stub(() => json({ status: { error_message: "nope" } }, init)),
      assetPlatforms,
    );

  it("the failure carries upstream and only the pathname", async () => {
    const err = await failWith({ status: 503 });
    expect(err.upstream).toBe("coingecko");
    expect(err.where).toBe("/api/v3/asset_platforms");
  });

  it("the key is not in the URL (it goes in a header)", async () => {
    const http = stub(() => json([]));
    await withCall(http, assetPlatforms, { COINGECKO_API_KEY: "s3cr3t-key" });
    expect(http.calls[0].request.url.href).not.toContain("s3cr3t-key");
  });
});

describe("retry", () => {
  // Retry policy lives in this package (the Effect client has none), so it is pinned here.
  // Asserts attempt counts, not time waited.

  const platforms = [{ id: "ethereum", chain_identifier: 1, name: "Ethereum" }];

  // First n requests fail with the given status, then succeed.
  const failingFirst = (n: number, status: number): Stub =>
    stubbing((_call, nth) => (nth < n ? new Error(String(status)) : platforms));

  // 429 + Retry-After (build a `Response`; the sentinel carries only a status code).
  const rateLimited = (retryAfterSec: number, failures: number): Stub =>
    stubbing((_call, nth) =>
      nth < failures
        ? new Response(null, { status: 429, headers: { "retry-after": String(retryAfterSec) } })
        : platforms,
    );

  describe("which errors trigger another attempt", () => {
    it("5xx means upstream unreachable: one retry succeeds", async () => {
      const stub = failingFirst(1, 503);
      await runDriven(stub, makeTokenEffects().fetchMarkets({ topN: 1 }));
      expect(stub.calls).toHaveLength(2);
    });

    it("retries are capped: persistent 5xx gives up after two attempts", async () => {
      const stub = failingFirst(99, 503);
      const err = await runDriven(stub, Effect.flip(makeTokenEffects().fetchMarkets({ topN: 1 })));
      expect(err._tag).toBe("UpstreamUnavailableError");
      expect(stub.calls).toHaveLength(2);
    });

    it("401 is a credentials problem: gives up after one attempt", async () => {
      const stub = failingFirst(99, 401);
      const err = await run(stub, Effect.flip(makeTokenEffects().fetchMarkets({ topN: 1 })));
      expect(err._tag).toBe("UpstreamAuthError");
      expect(stub.calls).toHaveLength(1);
    });
  });

  describe("Retry-After: honour upstream, within a tolerable cap", () => {
    it("a wait within the cap: waits, then retries once", async () => {
      const stub = rateLimited(1, 1); // 1 second, within the 2s cap
      await runDriven(stub, makeTokenEffects().fetchMarkets({ topN: 1 }));
      expect(stub.calls).toHaveLength(2);
    });

    // Equivalent of `exceedsMaxWait: "throw"`, deliberately opposite to the background-sync clamp: this path may
    // sit on a user's write path, so fail fast and let SWR serve stale.
    it("a wait over the cap: gives up immediately instead of clamping and waiting", async () => {
      const stub = rateLimited(RETRY_MAX_WAIT_MS / 1000 + 58, 99); // 60 seconds, far over the cap
      const err = await runDriven(stub, Effect.flip(makeTokenEffects().fetchMarkets({ topN: 1 })));
      expect(err._tag).toBe("UpstreamRateLimitError");
      expect(stub.calls).toHaveLength(1);
    });
  });

  describe("retry granularity is one request, not one method", () => {
    // A failed page 2 in `fetchMarkets` retries page 2 only, not from page 1.
    it("failure mid-pagination: only the failed page is retried", async () => {
      const rows = (pageNo: number) =>
        Array.from({ length: MARKETS_PER_PAGE }, (_, i) => ({
          id: `coin-${(pageNo - 1) * MARKETS_PER_PAGE + i}`,
          symbol: "c",
          name: "c",
          current_price: 1,
        }));

      let secondPageTries = 0;
      const stub = stubbing((call) => {
        const page = Number(call.query.get("page"));
        if (page === 2 && ++secondPageTries === 1) return new Error("503");
        return page >= 3 ? [] : rows(page);
      });

      await runDriven(stub, makeTokenEffects().fetchMarkets({ topN: MARKETS_PER_PAGE * 3 }));

      const pages = stub.calls.map((c) => c.query.get("page"));
      expect(pages.filter((p) => p === "1")).toHaveLength(1); // page 1 not repeated
      expect(pages.filter((p) => p === "2")).toHaveLength(2); // failed page retried once
    });
  });

  describe("two concurrent requests retry independently", () => {
    // `fetchRefIndex` fetches catalogue and platform table together; if the platform table fails only it retries.
    it("only one of two endpoints fails: only that one is retried", async () => {
      let platformTries = 0;
      const stub = stubbing((call) => {
        if (!call.path.includes("/asset_platforms")) return [];
        return ++platformTries === 1 ? new Error("503") : platforms;
      });

      await runDriven(stub, makeTokenEffects().fetchRefIndex());

      expect(stub.calls.filter((c) => c.path.includes("/asset_platforms"))).toHaveLength(2);
      expect(stub.calls.filter((c) => c.path.includes("/coins/list"))).toHaveLength(1);
    });
  });
});
