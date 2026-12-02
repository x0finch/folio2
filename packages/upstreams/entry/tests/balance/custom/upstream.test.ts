import type { UpstreamError, UpstreamNeeds } from "@folio/upstream-basic";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  type CustomConfig,
  decodeCustomConfig,
  hostOfOrigin,
  hostProblem,
} from "../../../src/balance/custom/config";
import { MAX_BODY_BYTES, MAX_PAGES } from "../../../src/balance/custom/constants";
import { parseRows } from "../../../src/balance/custom/parse";
import { customBalance } from "../../../src/balance/custom/upstream";
import { FolioHttpClient } from "../../../src/runtime/http-client";
import { guardedDispatcher } from "../../../src/runtime/outbound-guard";
import { RateLimitScopeOverride } from "../../../src/runtime/ratelimit";
import {
  type HttpClientRequestLike,
  httpStub,
  jsonResponse as json,
  runClient,
} from "../../../src/runtime/testing";
import { expectNoSecret, recorder, safeJson } from "../../contract/contract";
import fixture from "./fixtures/config.json";
import page1 from "./fixtures/holdings-page-1.json";
import page2 from "./fixtures/holdings-page-2.json";

const ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const KEY = "vault-key-123";
const OWN = { BETTER_AUTH_URL: "https://folio.example.com" };

const configOf = (change: Record<string, unknown> = {}): CustomConfig => {
  const result = decodeCustomConfig(JSON.stringify({ ...fixture, ...change }));
  if (!result.ok) throw new Error(result.message);
  return result.config;
};

type Ctx = Parameters<typeof customBalance.fetchBalances>[0];
const ctx = (
  creds: Record<string, unknown> = { config: configOf(), apiKey: KEY, address: ADDRESS },
  env: Record<string, string> = OWN,
): Ctx =>
  ({ account: { id: "a1", label: "Vault", connectorId: "custom", creds }, creds: env }) as Ctx;

// Cursor pagination over the two fixture pages.
const pages = ({ url }: HttpClientRequestLike) =>
  json(url.searchParams.get("cursor") === "c2" ? page2 : page1);

const run = <A, E>(
  reply: (request: HttpClientRequestLike, nth: number) => Response,
  effect: Effect.Effect<A, E, UpstreamNeeds>,
) => {
  const stub = httpStub(reply);
  return runClient(stub, effect, "none").then((value) => ({ value, calls: stub.calls }));
};
const failing = (
  reply: (request: HttpClientRequestLike, nth: number) => Response,
  effect: Effect.Effect<unknown, UpstreamError, UpstreamNeeds>,
) => run(reply, Effect.flip(effect));

describe("fetchBalances", () => {
  it("follows the cursor to the last page and fills the path from the account", async () => {
    const { value, calls } = await run(pages, customBalance.fetchBalances(ctx()));
    expect(value.balances.map((b) => b.symbol)).toEqual(["ETH", "USDC", "PTS", "SOL"]);
    expect(value.note).toBeUndefined();
    expect(calls.map((c) => c.request.url.href)).toEqual([
      `https://api.vault.example/v1/wallets/${ADDRESS}/holdings`,
      `https://api.vault.example/v1/wallets/${ADDRESS}/holdings?cursor=c2`,
    ]);
    expect(calls.every((c) => c.request.method === "GET")).toBe(true);
  });

  it("the source's own price values the row, never as a selfPrice", async () => {
    const { value } = await run(pages, customBalance.fetchBalances(ctx()));
    const eth = value.balances.find((b) => b.symbol === "ETH");
    expect(eth).toMatchObject({ price: 3000.5, value: 4500.75 });
    expect(eth?.selfPrice).toBeUndefined();
  });

  it("fills every {address} in the path", async () => {
    const creds = {
      config: configOf({ pagination: undefined, path: "/v1/{address}/holdings/{address}" }),
      apiKey: KEY,
      address: ADDRESS,
    };
    const { calls } = await run(pages, customBalance.fetchBalances(ctx(creds)));
    expect(calls[0].request.url.pathname).toBe(`/v1/${ADDRESS}/holdings/${ADDRESS}`);
  });

  it("an {address} in the query with no address stored is refused before any request", async () => {
    const creds = {
      config: configOf({ path: "/v1/holdings", query: { owner: "{address}" } }),
      apiKey: KEY,
    };
    const { value, calls } = await failing(pages, customBalance.fetchBalances(ctx(creds)));
    expect(value._tag).toBe("UpstreamRefusedError");
    expect(calls).toHaveLength(0);
  });

  it("a key that can't travel in a header fails as auth, not as a crash", async () => {
    const creds = {
      config: configOf({ pagination: undefined }),
      apiKey: "abc\ndef",
      address: ADDRESS,
    };
    const { value, calls } = await failing(pages, customBalance.fetchBalances(ctx(creds)));
    expect(value._tag).toBe("UpstreamAuthError");
    expect(calls).toHaveLength(0);
  });

  it("an address that is only dots is refused before any request", async () => {
    const creds = {
      config: configOf({ pagination: undefined }),
      apiKey: KEY,
      address: "..",
    };
    const { value, calls } = await failing(pages, customBalance.fetchBalances(ctx(creds)));
    expect(value._tag).toBe("UpstreamRefusedError");
    expect(calls).toHaveLength(0);
  });

  it("sends the fixed query, with the address filled in", async () => {
    const creds = {
      config: configOf({ pagination: undefined, query: { chain: "eth", owner: "{address}" } }),
      apiKey: KEY,
      address: ADDRESS,
    };
    const { calls } = await run(pages, customBalance.fetchBalances(ctx(creds)));
    const params = calls[0].request.url.searchParams;
    expect(params.get("chain")).toBe("eth");
    expect(params.get("owner")).toBe(ADDRESS);
  });

  describe("key placement", () => {
    const placed = async (auth: unknown) => {
      const creds = {
        config: configOf({ auth, pagination: undefined }),
        apiKey: KEY,
        address: ADDRESS,
      };
      const { calls } = await run(pages, customBalance.fetchBalances(ctx(creds)));
      return calls[0].request;
    };

    it("bearer → Authorization header", async () => {
      expect((await placed("bearer")).headers.authorization).toBe(`Bearer ${KEY}`);
    });

    it("header → the named header, nowhere else", async () => {
      const request = await placed({ header: "X-Vault-Key" });
      expect(request.headers["x-vault-key"]).toBe(KEY);
      expect(request.headers.authorization).toBeUndefined();
      expect(request.url.search).toBe("");
    });

    it("query → the named parameter", async () => {
      const request = await placed({ query: "apikey" });
      expect(request.url.searchParams.get("apikey")).toBe(KEY);
      expect(request.headers.authorization).toBeUndefined();
    });

    it.each([
      { query: "apikey" },
      { header: "X-Vault-Key" },
    ])("%j: the key reaches no span, log line or error", async (auth) => {
      const capture = recorder();
      const creds = { config: configOf({ auth }), apiKey: KEY, address: ADDRESS };
      const recorded = <A, E>(effect: Effect.Effect<A, E, UpstreamNeeds>) =>
        Effect.provide(effect, capture.layer);
      await run(pages, recorded(customBalance.fetchBalances(ctx(creds))));
      const { value: error } = await failing(
        () => json({}, { status: 500 }),
        recorded(customBalance.fetchBalances(ctx(creds))),
      );
      expect(capture.spanNames()).toContain("http.client.request");
      expectNoSecret([...capture.recorded(), safeJson(error)], [KEY]);
    });

    it("none → the key is never sent", async () => {
      const request = await placed("none");
      expect(JSON.stringify(request)).not.toContain(KEY);
    });
  });

  it("a keyed config without a key fails as auth before any request", async () => {
    const { value: error, calls } = await failing(
      pages,
      customBalance.fetchBalances(ctx({ config: configOf(), address: ADDRESS })),
    );
    expect(error._tag).toBe("UpstreamAuthError");
    expect(calls).toHaveLength(0);
  });

  describe("pagination", () => {
    it("page numbers in the path stop at the first empty page", async () => {
      const config = configOf({
        path: "/v1/holdings/{page}",
        pagination: { type: "page" },
        auth: "none",
      });
      const reply = ({ url }: HttpClientRequestLike) =>
        json(url.pathname.endsWith("/1") ? page1 : { data: { holdings: [] } });
      const { value, calls } = await run(reply, customBalance.fetchBalances(ctx({ config })));
      expect(calls.map((c) => c.request.url.pathname)).toEqual([
        "/v1/holdings/1",
        "/v1/holdings/2",
      ]);
      expect(value.balances).toHaveLength(3);
    });

    it("page numbers in a param start where the config says", async () => {
      const config = configOf({ pagination: { type: "page", param: "p", start: 0 } });
      const reply = (_: HttpClientRequestLike, nth: number) =>
        json(nth === 0 ? page1 : { data: { holdings: [] } });
      const { calls } = await run(
        reply,
        customBalance.fetchBalances(ctx({ ...ctx().account.creds, config })),
      );
      expect(calls.map((c) => c.request.url.searchParams.get("p"))).toEqual(["0", "1"]);
    });

    it(`stops at ${MAX_PAGES} pages and says so in a note`, async () => {
      // Each page holds a different coin, so only the cap ends the walk.
      const endless = (_: HttpClientRequestLike, nth: number) =>
        json({
          ...page2,
          data: {
            holdings: page2.data.holdings.map((h) => ({
              ...h,
              asset: { ...h.asset, ticker: `${h.asset.ticker}${nth}` },
            })),
          },
          next: `c${nth + 10}`,
        });
      const { value, calls } = await run(endless, customBalance.fetchBalances(ctx()));
      expect(calls).toHaveLength(MAX_PAGES);
      expect(value.balances).toHaveLength(MAX_PAGES);
      expect(value.note?.[0]?.content).toContain(`first ${MAX_PAGES} pages`);
    });

    it("a page that repeats the previous one ends the walk without counting it twice", async () => {
      const config = configOf({ pagination: { type: "page", param: "p" } });
      const { value, calls } = await run(
        () => json(page1),
        customBalance.fetchBalances(ctx({ ...ctx().account.creds, config })),
      );
      expect(calls).toHaveLength(2);
      const once = await run(
        () => json(page1),
        customBalance.fetchBalances(
          ctx({ ...ctx().account.creds, config: configOf({ pagination: undefined }) }),
        ),
      );
      expect(value.balances).toEqual(once.value.balances);
      // An ignored parameter and a wrong `start` look the same, so it says so.
      expect(value.note?.[0]?.content).toContain("already sent");
    });

    it("a 404 or a body without rows past the first page ends the walk", async () => {
      const config = configOf({ pagination: { type: "page", param: "p" } });
      for (const end of [
        () => json({ error: "not found" }, { status: 404 }),
        () => json({ error: "out of range" }),
      ]) {
        const reply = (_: HttpClientRequestLike, nth: number) => (nth === 0 ? json(page1) : end());
        const { value, calls } = await run(
          reply,
          customBalance.fetchBalances(ctx({ ...ctx().account.creds, config })),
        );
        expect(calls).toHaveLength(2);
        expect(value.balances.length).toBeGreaterThan(0);
      }
    });

    it("a later page without rows keeps what was read and says so; a 404 ends quietly", async () => {
      const config = configOf({ pagination: { type: "page", param: "p" } });
      const fetchWith = (end: () => Response) =>
        run(
          (_: HttpClientRequestLike, nth: number) => (nth === 0 ? json(page1) : end()),
          customBalance.fetchBalances(ctx({ ...ctx().account.creds, config })),
        );
      const broken = await fetchWith(() => json({ error: "try later" }));
      expect(broken.value.note?.[0]?.content).toContain("no rows");
      const ended = await fetchWith(() => json({ error: "not found" }, { status: 404 }));
      expect(ended.value.note).toBeUndefined();
    });

    it("a numeric cursor of 0 is the last page", async () => {
      const { calls } = await run(
        () => json({ ...page1, next: 0 }),
        customBalance.fetchBalances(ctx()),
      );
      expect(calls).toHaveLength(1);
    });

    it("pages that cycle are counted once and the read is marked uncertain", async () => {
      const config = configOf({ pagination: { type: "page", param: "p" } });
      // A, B, A, B, …: a source wrapping the page number.
      const reply = (_: HttpClientRequestLike, nth: number) => json(nth % 2 === 0 ? page1 : page2);
      const { value, calls } = await run(
        reply,
        customBalance.fetchBalances(ctx({ ...ctx().account.creds, config })),
      );
      expect(calls).toHaveLength(3);
      expect(value.balances.map((b) => b.symbol)).toEqual(["ETH", "USDC", "PTS", "SOL"]);
      expect(value.note?.[0]?.content).toContain("already sent");
    });

    it("cursors that cycle end the walk", async () => {
      const cycle = (_: HttpClientRequestLike, nth: number) =>
        json({
          ...page2,
          data: {
            holdings: page2.data.holdings.map((h) => ({
              ...h,
              asset: { ...h.asset, ticker: `${h.asset.ticker}${nth}` },
            })),
          },
          next: nth % 2 === 0 ? "a" : "b",
        });
      const { calls } = await run(cycle, customBalance.fetchBalances(ctx()));
      expect(calls).toHaveLength(3); // start, a, b — then a again
    });

    it("a cursor that repeats ends the walk", async () => {
      // Different rows each time, so only the cursor gives the loop away.
      const stuck = (_: HttpClientRequestLike, nth: number) =>
        json({
          ...page2,
          data: {
            holdings: page2.data.holdings.map((h) => ({
              ...h,
              asset: { ...h.asset, ticker: `${h.asset.ticker}${nth}` },
            })),
          },
          next: "same",
        });
      const { value, calls } = await run(stuck, customBalance.fetchBalances(ctx()));
      expect(calls).toHaveLength(2);
      expect(value.note?.[0]?.content).toContain("already sent");
    });
  });

  describe("safety at fetch time", () => {
    // Built past the save-time schema, as a config stored before a rule existed would be.
    const unchecked = (host: string) => ({
      config: { ...configOf(), host },
      apiKey: KEY,
      address: ADDRESS,
    });

    it.each([
      "127.0.0.1",
      "[::1]",
      "localhost",
      "svc.internal",
      "folio.example.com",
      "api.folio.example.com",
    ])("refuses %s without a request", async (host) => {
      const { value: error, calls } = await failing(
        pages,
        customBalance.fetchBalances(ctx(unchecked(host))),
      );
      expect(error._tag).toBe("UpstreamRefusedError");
      expect(calls).toHaveLength(0);
    });

    it("every request goes through the private-address guard, with the deployment's allowlist", async () => {
      // A public-looking name can still resolve to a private address; only the guard on the
      // socket stops that, so the real client must hand it to `fetch` on each page.
      const inits: RequestInit[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        inits.push(init ?? {});
        const url = new URL(input instanceof Request ? input.url : String(input));
        return json(url.searchParams.get("cursor") === "c2" ? page2 : page1);
      });
      await customBalance
        .fetchBalances(ctx(undefined, { ...OWN, OUTBOUND_ALLOW_PRIVATE_HOSTS: "vault.lan" }))
        .pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              FolioHttpClient,
              Layer.succeed(RateLimitScopeOverride, "none"),
              TestClock.layer(),
            ),
          ),
          Effect.runPromise,
        )
        .finally(() => vi.restoreAllMocks());
      expect(inits).toHaveLength(2);
      for (const init of inits) {
        expect((init as { dispatcher?: unknown }).dispatcher).toBe(guardedDispatcher("vault.lan"));
      }
    });

    it("a redirect is refused, not followed", async () => {
      const redirect = () =>
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
      const { value: error, calls } = await failing(redirect, customBalance.fetchBalances(ctx()));
      expect(error._tag).toBe("UpstreamRefusedError");
      expect(error.cause).toBe("redirect");
      expect(calls).toHaveLength(1);
    });

    it("a body over the cap is refused", async () => {
      const huge = () =>
        new Response(`{"data":{"holdings":[]},"pad":"${"x".repeat(MAX_BODY_BYTES)}"}`, {
          status: 200,
        });
      const { value: error } = await failing(huge, customBalance.fetchBalances(ctx()));
      expect(error._tag).toBe("UpstreamRefusedError");
      expect(error.cause).toContain("body over");
    });

    it("{address} without an address is refused without a request", async () => {
      const { value: error, calls } = await failing(
        pages,
        customBalance.fetchBalances(ctx({ config: configOf(), apiKey: KEY })),
      );
      expect(error._tag).toBe("UpstreamRefusedError");
      expect(calls).toHaveLength(0);
    });

    it("an address can't escape its path segment", async () => {
      const creds = { config: configOf(), apiKey: KEY, address: "../../admin?x=1" };
      const { calls } = await run(pages, customBalance.fetchBalances(ctx(creds)));
      expect(calls[0].request.url.pathname).toBe("/v1/wallets/..%2F..%2Fadmin%3Fx%3D1/holdings");
      expect(calls[0].request.url.host).toBe("api.vault.example");
    });
  });

  it("rows that match none of the configured fields fail as parse", async () => {
    const config = configOf({ fields: { symbol: "ticker", amount: "qty" } });
    const { value: error } = await failing(
      pages,
      customBalance.fetchBalances(ctx({ config, apiKey: KEY, address: ADDRESS })),
    );
    expect(error._tag).toBe("UpstreamParseError");
  });

  it("rows path that isn't an array fails as parse", async () => {
    const config = configOf({ rows: "data" });
    const { value: error } = await failing(
      pages,
      customBalance.fetchBalances(ctx({ config, apiKey: KEY, address: ADDRESS })),
    );
    expect(error._tag).toBe("UpstreamParseError");
  });

  it("an empty source is an empty account, not an error", async () => {
    const { value } = await run(
      () => json({ data: { holdings: [] } }),
      customBalance.fetchBalances(ctx()),
    );
    expect(value.balances).toEqual([]);
  });
});

describe("validateAccount", () => {
  it("checks the config without touching the network", async () => {
    const { value, calls } = await run(pages, customBalance.validateAccount(ctx()));
    expect(value).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("refuses the deployment's own domain", async () => {
    const creds = { config: configOf({ host: "folio.example.com" }), address: ADDRESS };
    const { value: error, calls } = await failing(pages, customBalance.validateAccount(ctx(creds)));
    expect(error._tag).toBe("UpstreamRefusedError");
    expect(calls).toHaveLength(0);
  });
});

describe("config", () => {
  const valid = { ...fixture } as Record<string, unknown>;
  const decode = (config: unknown) => decodeCustomConfig(JSON.stringify(config));
  const messageOf = (config: unknown): string => {
    const result = decode(config);
    return result.ok ? "" : result.message;
  };

  describe("decodeCustomConfig", () => {
    it("accepts the fixture config", () => {
      const result = decode(valid);
      expect(result.ok && result.config.host).toBe("api.vault.example");
    });

    it("accepts the minimal shape: host, path, symbol and amount", () => {
      expect(
        decode({ host: "x.example.com", path: "/b", fields: { symbol: "s", amount: "a" } }).ok,
      ).toBe(true);
    });

    it("accepts every auth placement", () => {
      for (const auth of ["none", "bearer", { header: "X-Api-Key" }, { query: "apikey" }]) {
        expect(decode({ ...valid, auth }).ok, JSON.stringify(auth)).toBe(true);
      }
    });

    it("accepts fixed query parameters, with {address} in a value", () => {
      expect(decode({ ...valid, query: { chain: "eth", owner: "{address}" } }).ok).toBe(true);
      // Names that merely contain "token" or "auth" are not keys.
      expect(decode({ ...valid, query: { tokens: "true", author: "x", tokenId: "1" } }).ok).toBe(
        true,
      );
    });

    it.each([
      ["a value with an unknown placeholder", { query: { x: "{page}" } }],
      ["a value with & or =", { query: { x: "a&b=c" } }],
      ["a key-like name", { query: { apikey: "abc123" } }],
      ["a token-like name", { query: { access_token: "abc123" } }],
      ["an auth token", { query: { auth_token: "abc123" } }],
      ["an access key", { query: { access_key: "abc123" } }],
      ["a camelCase token", { query: { apiToken: "abc123" } }],
      ["a dashed key", { query: { "x-api-key": "abc123" } }],
      ["a name the key already uses", { auth: { query: "apikey" }, query: { apikey: "x" } }],
      [
        "a name the pagination already uses",
        { pagination: { type: "page", param: "p" }, query: { p: "1" } },
      ],
      [
        "too many parameters",
        { query: Object.fromEntries([...Array(11)].map((_, i) => [`q${i}`, "1"])) },
      ],
    ])("rejects a query with %s", (_, over) => {
      expect(decode({ ...valid, ...over }).ok).toBe(false);
    });

    it("accepts page pagination in the path or in a param", () => {
      expect(decode({ ...valid, path: "/v1/h/{page}", pagination: { type: "page" } }).ok).toBe(
        true,
      );
      expect(decode({ ...valid, pagination: { type: "page", param: "p", start: 0 } }).ok).toBe(
        true,
      );
    });

    it.each([
      ["not JSON", "{"],
      ["an unknown key (a typo)", JSON.stringify({ ...valid, feilds: {} })],
      ["no fields", JSON.stringify({ ...valid, fields: undefined })],
      ["no amount", JSON.stringify({ ...valid, fields: { symbol: "s" } })],
    ])("rejects %s", (_, raw) => {
      expect(decodeCustomConfig(raw).ok).toBe(false);
    });

    it.each([
      ["a scheme", { host: "https://api.vault.example" }],
      ["a port", { host: "api.vault.example:8443" }],
      ["uppercase", { host: "API.vault.example" }],
      ["an IPv4 literal", { host: "127.0.0.1" }],
      ["an IPv6 literal", { host: "[::1]" }],
      ["localhost", { host: "localhost" }],
      ["a .localhost name", { host: "app.localhost" }],
      ["a .local name", { host: "nas.local" }],
      ["a .internal name", { host: "db.internal" }],
      ["a single label", { host: "intranet" }],
      ["a numeric last label", { host: "0x7f.1" }],
      ["an IP-echo name", { host: "127.0.0.1.nip.io" }],
      ["a relative path", { path: "v1/holdings" }],
      ["a query in the path", { path: "/v1/holdings?key=abc" }],
      ["a fragment in the path", { path: "/v1/holdings#x" }],
      ["a protocol-relative path", { path: "//evil.example/x" }],
      ["a dot-dot segment", { path: "/v1/../admin" }],
      ["an encoded dot-dot segment", { path: "/v1/%2e%2E/admin" }],
      ["an encoded slash", { path: "/v1/a%2Fb" }],
      ["an unknown placeholder", { path: "/v1/{apiKey}" }],
      ["an unclosed placeholder", { path: "/v1/{address" }],
      ["{page} without page pagination", { path: "/v1/{page}", pagination: undefined }],
      ["page pagination with nowhere to go", { pagination: { type: "page" } }],
      [
        "page in both path and param",
        { path: "/v/{page}", pagination: { type: "page", param: "p" } },
      ],
      ["a cursor without next", { pagination: { type: "cursor", param: "c" } }],
      ["a forbidden key header", { auth: { header: "Host" } }],
      ["the cookie header", { auth: { header: "cookie" } }],
      ["a proxy header", { auth: { header: "X-Forwarded-For" } }],
      ["a malformed header name", { auth: { header: "X Api Key" } }],
      ["key and cursor on one param", { auth: { query: "cursor" } }],
      ["contract without chain", { fields: { symbol: "s", amount: "a", contract: "c" } }],
      ["a malformed dot path", { rows: "data..holdings" }],
    ])("rejects %s", (_, change) => {
      expect(messageOf({ ...valid, ...change })).not.toBe("");
    });

    it("explains the problem in the message", () => {
      expect(messageOf({ ...valid, host: "127.0.0.1" })).toContain("IP literals");
      expect(
        messageOf({ ...valid, fields: { symbol: "s", amount: "a", contract: "c" } }),
      ).toContain("contract needs chain");
    });
  });

  describe("hostProblem", () => {
    it("passes a public hostname", () => {
      expect(hostProblem("api.vault.example")).toBeUndefined();
      expect(hostProblem("xn--80ak6aa92e.xn--p1ai")).toBeUndefined();
    });

    it("refuses the deployment's own domain and its subdomains", () => {
      expect(hostProblem("folio.example.com", "folio.example.com")).toContain("own domain");
      expect(hostProblem("api.folio.example.com", "folio.example.com")).toContain("own domain");
      expect(hostProblem("example.com", "folio.example.com")).toBeUndefined();
      expect(hostProblem("notfolio.example.com", "folio.example.com")).toBeUndefined();
    });
  });

  describe("hostOfOrigin", () => {
    it("reads the hostname of an origin, ignoring anything that isn't a URL", () => {
      expect(hostOfOrigin("https://Folio.Example.com:8443/")).toBe("folio.example.com");
      expect(hostOfOrigin("not a url")).toBeUndefined();
      expect(hostOfOrigin(undefined)).toBeUndefined();
    });
  });
});

describe("parse", () => {
  const configOf = (change: Record<string, unknown> = {}): CustomConfig => {
    const result = decodeCustomConfig(JSON.stringify({ ...fixture, ...change }));
    if (!result.ok) throw new Error(result.message);
    return result.config;
  };

  const fields = fixture.fields;

  describe("parseRows", () => {
    it("golden: the fixture pages", () => {
      const rows = [...page1.data.holdings, ...page2.data.holdings];
      expect(parseRows(rows, configOf())).toEqual({
        readable: 5,
        balances: [
          {
            kind: "spot",
            symbol: "ETH",
            amount: 1.5,
            price: 3000.5,
            value: 4500.75,
            tokenRef: "custom/custom:API.VAULT.EXAMPLE:EVM%3A1:ETH",
            name: "Ether",
          },
          {
            kind: "spot",
            symbol: "USDC",
            amount: 250,
            price: 1,
            value: 250,
            tokenRef: "evm:1/contract:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            name: "USD Coin",
          },
          {
            kind: "spot",
            symbol: "PTS",
            amount: 42,
            value: 0,
            tokenRef: "custom/custom:API.VAULT.EXAMPLE:PTS",
            name: "Vault points",
          },
          {
            kind: "spot",
            symbol: "SOL",
            amount: 2,
            value: 0,
            tokenRef: "custom/custom:API.VAULT.EXAMPLE:SOLANA:SOL",
            name: "Solana",
          },
        ],
      });
    });

    it("without chain fields every row is keyed by host and symbol", () => {
      const config = configOf({ fields: { symbol: fields.symbol, amount: "usd" } });
      const { balances } = parseRows(page1.data.holdings, config);
      expect(balances.map((b) => b.tokenRef)).toEqual([
        "custom/custom:API.VAULT.EXAMPLE:ETH",
        "custom/custom:API.VAULT.EXAMPLE:USDC",
      ]);
    });

    it("scales raw integers past 2^53 without rounding first", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", decimals: "d" } });
      // Dividing the rounded raw number gives 1.1529651045736466 here.
      const { balances } = parseRows([{ s: "X", a: "1152965104573646484", d: "18" }], config);
      expect(balances[0]?.amount).toBe(1.1529651045736464);
      const small = parseRows([{ s: "X", a: "5", d: 3 }], config).balances[0];
      expect(small?.amount).toBe(0.005);
    });

    it("with decimals, a fractional raw amount is unreadable", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", decimals: "d" } });
      expect(parseRows([{ s: "X", a: "1.5", d: 2 }], config).readable).toBe(0);
      expect(parseRows([{ s: "X", a: "5", d: 99 }], config).readable).toBe(0);
    });

    it("with decimals, a negative raw amount (a debt) is readable but not held", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", decimals: "d" } });
      expect(parseRows([{ s: "USDC", a: "-1000000", d: 6 }], config)).toEqual({
        balances: [],
        readable: 1,
      });
    });

    it("without decimals, takes numbers and numeric strings as they are", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a" } });
      const { balances } = parseRows(
        [
          { s: "A", a: 1.25 },
          { s: "B", a: " 2.5 " },
          { s: "C", a: "1e3" },
          { s: "D", a: "lots" },
          { s: "E", a: -1 },
        ],
        config,
      );
      expect(balances.map((b) => [b.symbol, b.amount])).toEqual([
        ["A", 1.25],
        ["B", 2.5],
        ["C", 1000],
      ]);
    });

    it("drops rows whose symbol can't name a token", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a" } });
      const rows = [
        { s: "" },
        { s: "A/B", a: 1 },
        { s: "X".repeat(40), a: 1 },
        { a: 1 },
        "junk",
        null,
      ];
      expect(parseRows(rows, config)).toEqual({ balances: [], readable: 0 });
    });

    it("falls back to the custom ref when chain or contract can't form a ref", () => {
      const config = configOf({
        fields: { symbol: "s", amount: "a", chain: "c", contract: "k" },
      });
      const { balances } = parseRows(
        [
          { s: "A", a: 1, c: "evm/1" },
          { s: "B", a: 1, c: "evm:1", k: "0xabc/def" },
        ],
        config,
      );
      expect(balances.map((b) => b.tokenRef)).toEqual([
        "custom/custom:API.VAULT.EXAMPLE:A",
        "custom/custom:API.VAULT.EXAMPLE:EVM%3A1:B",
      ]);
    });

    it("an empty contract never claims the chain's native coin", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", chain: "c", contract: "k" } });
      const { balances } = parseRows(
        [
          { s: "ORDI", a: 1, c: "bitcoin", k: "" },
          { s: "BTC", a: 1, c: "bitcoin", k: "" },
        ],
        config,
      );
      const refs = balances.map((b) => b.tokenRef);
      expect(new Set(refs).size).toBe(2);
      expect(refs.some((r) => r.endsWith("/native"))).toBe(false);
    });

    it("a chain without a contract field never folds coins into one native ref", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", chain: "c" } });
      const { balances } = parseRows(
        [
          { s: "ETH", a: 10, c: "evm:1" },
          { s: "USDC", a: 500, c: "evm:1" },
        ],
        config,
      );
      const refs = balances.map((b) => b.tokenRef);
      expect(new Set(refs).size).toBe(2);
      expect(refs.some((r) => r.endsWith("/native"))).toBe(false);
    });

    it("a number that overflows makes its row unreadable, not the call", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", price: "p" } });
      const { balances, readable } = parseRows(
        [
          { s: "HUGE", a: "1e400" },
          { s: "X", a: "1e10", p: "1e300" },
          { s: "OK", a: 1, p: 2 },
        ],
        config,
      );
      expect(readable).toBe(2);
      expect(balances.map((b) => [b.symbol, b.value])).toEqual([
        ["X", 0],
        ["OK", 2],
      ]);
    });

    it("a `:` in a chain or symbol can't make two rows meet", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", chain: "c" } });
      const { balances } = parseRows(
        [
          { s: "USDC", a: 1, c: "eth" },
          { s: "eth:USDC", a: 1 },
        ],
        config,
      );
      expect(new Set(balances.map((b) => b.tokenRef)).size).toBe(2);
    });

    it("drops an oversized name, keeps the row", () => {
      const config = configOf({ fields: { symbol: "s", amount: "a", name: "n" } });
      const { balances } = parseRows([{ s: "A", a: 1, n: "x".repeat(129) }], config);
      expect(balances).toHaveLength(1);
      expect(balances[0]?.name).toBeUndefined();
    });

    it("reads own properties only", () => {
      const config = configOf({ fields: { symbol: "s", amount: "constructor.length" } });
      expect(parseRows([{ s: "A" }], config).readable).toBe(0);
    });
  });
});
