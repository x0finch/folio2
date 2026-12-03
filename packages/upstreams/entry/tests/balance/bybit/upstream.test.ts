import { walletOf } from "@folio/connectors-basic";
import { isRetryable, type UpstreamError, type UpstreamNeeds } from "@folio/upstream-basic";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildPriceHint,
  parseEarn,
  parseFunding,
  parseUnified,
} from "../../../src/balance/bybit/parse";
import { bybitBalance } from "../../../src/balance/bybit/upstream";
import {
  type HttpStub,
  httpStub,
  jsonResponse as json,
  runClient,
} from "../../../src/runtime/testing";
import earnFlexible from "./fixtures/earn-flexible.json";
import earnOnchain from "./fixtures/earn-onchain.json";
import expectedFlexible from "./fixtures/expected-flexible-earn.json";
import expectedFunding from "./fixtures/expected-funding-balances.json";
import expectedOnchain from "./fixtures/expected-onchain-earn.json";
import expectedUnified from "./fixtures/expected-unified-balances.json";
import funding from "./fixtures/funding.json";
import wallet from "./fixtures/wallet-balance.json";
import walletBalance from "./fixtures/wallet-balance.json";

const CREDS = { apiKey: "the-key", secret: "the-secret" };

// An independent reference: what is checked is which string was signed.
async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)),
  );
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const okEmpty = () => json({ retCode: 0, result: { list: [] } });

// Routes by pathname, or by `category=` for the two earn buckets that share one path.
function upstream(routes: Record<string, () => Response> = {}): HttpStub {
  return httpStub((request) => {
    const { pathname, searchParams } = request.url;
    for (const [fragment, reply] of Object.entries(routes)) {
      if (fragment.startsWith("category=")) {
        if (searchParams.get("category") === fragment.slice("category=".length)) return reply();
      } else if (pathname.includes(fragment)) {
        return reply();
      }
    }
    if (pathname.includes("/v5/earn/position")) {
      return json(searchParams.get("category") === "OnChain" ? earnOnchain : earnFlexible);
    }
    if (pathname.includes("/query-account-coins-balance")) return json(funding);
    return json(wallet);
  });
}

type Ctx = Parameters<typeof bybitBalance.fetchBalances>[0];
const ctx = (providerCreds: Record<string, string> = {}): Ctx =>
  ({
    account: { id: "a1", label: "Bybit", connectorId: "bybit", creds: CREDS },
    creds: providerCreds,
  }) as unknown as Ctx;

const run = <A>(stub: HttpStub, effect: Effect.Effect<A, UpstreamError, UpstreamNeeds>) =>
  runClient(stub, effect);
const failing = (
  stub: HttpStub,
  effect: Effect.Effect<unknown, UpstreamError, UpstreamNeeds>,
): Promise<UpstreamError> => runClient(stub, Effect.flip(effect));

describe("signing", () => {
  it("signs timestamp + apiKey + recvWindow + the query actually sent, hex", async () => {
    const stub = upstream();
    await run(stub, bybitBalance.validateAccount(ctx()));
    const { url, headers } = stub.calls[0].request;
    expect(url.searchParams.toString()).toBe("accountType=UNIFIED");
    // TestClock starts at 0.
    expect(headers["X-BAPI-TIMESTAMP"]).toBe("0");
    expect(headers["X-BAPI-SIGN"]).toBe(
      await hmacHex(CREDS.secret, `0${CREDS.apiKey}5000accountType=UNIFIED`),
    );
    expect(headers["X-BAPI-API-KEY"]).toBe(CREDS.apiKey);
    expect(headers["X-BAPI-RECV-WINDOW"]).toBe("5000");
    expect(headers["X-BAPI-SIGN-TYPE"]).toBe("2");
  });

  it("every bucket signs its own query; the secret is neither in the URL nor the headers", async () => {
    const stub = upstream();
    await run(stub, bybitBalance.fetchBalances(ctx()));
    for (const { request } of stub.calls) {
      const query = request.url.searchParams.toString();
      expect(request.headers["X-BAPI-SIGN"]).toBe(
        await hmacHex(CREDS.secret, `0${CREDS.apiKey}5000${query}`),
      );
      expect(request.url.href).not.toContain(CREDS.secret);
      expect(JSON.stringify(request.headers)).not.toContain(CREDS.secret);
    }
  });
});

describe("fetchBalances", () => {
  it("four buckets (unified / funding / two earn categories) merged into spot", async () => {
    const stub = upstream();
    const { balances, note } = await run(stub, bybitBalance.fetchBalances(ctx()));

    expect(stub.calls.map((c) => c.request.url.search).sort()).toEqual([
      "?accountType=FUND",
      "?accountType=UNIFIED",
      "?category=FlexibleSaving",
      "?category=OnChain",
    ]);
    expect(stub.calls.every((c) => c.request.url.origin === "https://api.bybit.com")).toBe(true);
    expect(balances.some((b) => b.note?.group === "funding")).toBe(true);
    expect(balances.filter((b) => b.note?.group === "earn").map((b) => b.note?.content)).toEqual(
      expect.arrayContaining(["Flexible", "On-chain"]),
    );
    expect(note).toBeUndefined();
  });

  it("a transient bucket failure leaves only its wallet unread: the rest is returned, the wallet named for carry-over", async () => {
    const stub = upstream({ "/query-account-coins-balance": () => json({}, { status: 504 }) });
    const { balances, unread } = await run(stub, bybitBalance.fetchBalances(ctx()));
    expect(balances.some((b) => walletOf(b) === "spot")).toBe(true);
    expect(balances.some((b) => walletOf(b) === "funding")).toBe(false);
    expect(unread?.map(({ wallet, name }) => [wallet, name])).toEqual([["funding", "Funding"]]);
  });

  it("every bucket down: the whole account fails, retryable", async () => {
    const down = () => json({}, { status: 504 });
    const stub = upstream({
      "/wallet-balance": down,
      "/query-account-coins-balance": down,
      "/earn/position": down,
    });
    expect(isRetryable(await failing(stub, bybitBalance.fetchBalances(ctx())))).toBe(true);
  });

  it("a permission code in a 200 names the bucket in the note; the rest still sync", async () => {
    const stub = upstream({
      "category=OnChain": () => json({ retCode: 10005, retMsg: "permission denied" }),
    });
    const { balances, note } = await run(stub, bybitBalance.fetchBalances(ctx()));
    expect(note?.find((n) => n.title === "Buckets not synced")?.content).toBe(
      "Earn (On-chain) — check the API key's permissions",
    );
    expect(balances.some((b) => b.note?.content === "Flexible")).toBe(true);
  });

  it("a non-zero totalPerpUPL gets the futures note; zero doesn't", async () => {
    const withUpl = (totalPerpUPL: string) =>
      upstream({
        "/v5/account/wallet-balance": () =>
          json({ retCode: 0, result: { list: [{ coin: [], totalPerpUPL }] } }),
        "/query-account-coins-balance": okEmpty,
        "/v5/earn/position": okEmpty,
      });
    const open = await run(withUpl("-123.456"), bybitBalance.fetchBalances(ctx()));
    expect(open.note?.map((n) => n.says)).toEqual(["futuresNotCounted"]);
    const flat = await run(withUpl("0"), bybitBalance.fetchBalances(ctx()));
    expect(flat.note).toBeUndefined();
  });

  it("the base override replaces the host; it is the only env name, public", async () => {
    const overrides = { BYBIT_API_BASE: "https://px.example/bybit" };
    expect(bybitBalance.creds.map((f) => f.key)).toEqual(Object.keys(overrides));
    expect(bybitBalance.creds.every((f) => f.type === "public")).toBe(true);

    const stub = upstream();
    await run(stub, bybitBalance.fetchBalances(ctx(overrides)));
    const urls = stub.calls.map((c) => c.request.url.href);
    expect(urls.every((u) => u.startsWith("https://px.example/bybit/v5/"))).toBe(true);
  });
});

describe("failure classification", () => {
  const failWith = (reply: () => Response) =>
    failing(httpStub(reply), bybitBalance.validateAccount(ctx()));

  it("auth retCodes in a 200 are auth; other codes are the upstream's fault", async () => {
    for (const retCode of [10003, 10004, 10005, 10010, 33004]) {
      const stub = httpStub(() => json({ retCode, retMsg: "boom" }));
      expect(await run(stub, bybitBalance.validateAccount(ctx()))).toBe(false);
    }
    expect((await failWith(() => json({ retCode: 10016, retMsg: "boom" })))._tag).toBe(
      "UpstreamUnavailableError",
    );
  });

  it("its rate limit, sent as 200 + retCode 10006, is a rate limit, not an outage", async () => {
    const err = await failWith(() => json({ retCode: 10006, retMsg: "Too many visits!" }));
    expect(err._tag).toBe("UpstreamRateLimitError");
  });

  it("retCode and retMsg go into cause, not posing as an HTTP status", async () => {
    const err = await failWith(() => json({ retCode: 10016, retMsg: "server error" }));
    expect(err.status).toBeUndefined();
    expect(String(err.cause)).toBe("bybit retCode 10016: server error");
  });

  it("a bare null body is a parse failure, not a crash", async () => {
    expect((await failWith(() => json(null)))._tag).toBe("UpstreamParseError");
  });
});

describe("parse", () => {
  // Two fixtures correspond one to one: wallet-balance.json (the recorded /v5/account/wallet-balance UNIFIED response) and expected-unified-balances.json.
  // Covers: walletBalance to amount (uPnL excluded, equity not used), usdValue to value (own valuation), price=usdValue/amount,
  // skipping walletBalance<=0 (DUST), locked to a Locked note.
  describe("parseUnified (golden: fixture in → fixture out)", () => {
    const coins = walletBalance.result.list[0].coin;

    it("maps recorded UNIFIED coins to expected-unified-balances", () => {
      expect(parseUnified(coins)).toEqual(expectedUnified);
    });

    // A zero price would pin the coin at $0; an absent one lets the oracle value it.
    it("a coin Bybit doesn't price (usdValue 0): price omitted, value 0", () => {
      const [row] = parseUnified([
        { coin: "WLFI", walletBalance: "120", usdValue: "0", locked: "0" },
      ]);
      expect(row).toMatchObject({ symbol: "WLFI", amount: 120, value: 0 });
      expect(row?.price).toBeUndefined();
    });
  });

  // Funding account (FUND) golden: funding.json (the recorded /asset/transfer/query-account-coins-balance response) + the unified account's price hint
  // table to expected-funding-balances.json. Covers: walletBalance to amount, stablecoin ~1 (USDT), unified-account price reuse (BTC),
  // unpriced tokens value 0 left to the oracle (WLFI), each carrying note.group:"funding".
  describe("parseFunding (golden: fixture in → fixture out)", () => {
    it("maps recorded funding assets + price hint to expected-funding-balances", () => {
      const hint = buildPriceHint(walletBalance.result.list[0].coin);
      expect(parseFunding(funding.result.balance, hint)).toEqual(expectedFunding);
    });
  });

  // Earn golden: earn-flexible/onchain.json + the unified account's price hint table to expectation. Covers: amount to amount, category label (Flexible / On-chain),
  // note.group:"earn", price reuse from the unified account (BTC) / stablecoin (USDT), skipping amount<=0 (redeemed residue).
  // No APY is marked (Bybit's position endpoint has no APR).
  describe("parseEarn (golden: fixture in → fixture out)", () => {
    const hint = buildPriceHint(walletBalance.result.list[0].coin);
    it("flexible: amount to amount, category note content='Flexible', group earn; skips amount=0", () => {
      expect(parseEarn(earnFlexible.result.list, "Flexible", hint)).toEqual(expectedFlexible);
    });
    it("on-chain: category note content='On-chain', group earn", () => {
      expect(parseEarn(earnOnchain.result.list, "On-chain", hint)).toEqual(expectedOnchain);
    });
  });
});
