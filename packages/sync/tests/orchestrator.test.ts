import type { Balance } from "@folio/connectors-basic";
import type { AccountSafe } from "@folio/db";
import {
  UpstreamAuthError,
  type UpstreamError,
  UpstreamParseError,
  UpstreamRateLimitError,
  UpstreamUnavailableError,
} from "@folio/upstream-basic";
import { FetchOnly } from "@folio/upstream-basic/ports";
import { binanceBalance, RateLimitScopeOverride } from "@folio/upstreams";
import { httpStub, jsonResponse } from "@folio/upstreams/testing";
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  depError,
  type FetchOutcome,
  Sweep,
  SYNC_CONCURRENCY,
  type SyncLogger,
  type SyncServices,
} from "../src";
import { platformOf } from "../src/platform";
import { type FakeOptions, fakeServices } from "./fakes";

const syncWith = (layer: Layer.Layer<SyncServices>, userId: string) =>
  Sweep.syncUserStream(userId).pipe(
    Stream.runCollect,
    Effect.map((results) => ({ results })),
    Effect.provide(layer),
  );

const runSync = (layer: Layer.Layer<SyncServices>, userId: string) =>
  Effect.runPromise(syncWith(layer, userId));

// Orchestration only: retry / skip / revalue / failure isolation / logging / snapshot writes. Fetches use controllable stubs.

function capturingLogger() {
  const entries: Array<{ level: string; msg: string; props?: Record<string, unknown> }> = [];
  const mk = (level: string) => (msg: string, props?: Record<string, unknown>) =>
    entries.push({ level, msg, props });
  const log: SyncLogger = {
    debug: mk("debug"),
    info: mk("info"),
    warning: mk("warning"),
    error: mk("error"),
  };
  return { log, entries };
}

function account(overrides: Partial<AccountSafe> = {}): AccountSafe {
  return {
    id: "a1",
    userId: "u1",
    connectorId: "manual",
    platform: null,
    label: "Wallet",
    createdAt: 0,
    archivedAt: null,
    ...overrides,
  };
}
const bal = (symbol: string, value: number): Balance => ({
  symbol,
  tokenRef: `binance/issued:${symbol}`,
  amount: 1,
  value,
  kind: "spot",
});
const ok = (balances: Balance[]): FetchOutcome => ({
  status: "ok",
  balances,
  totalUsd: balances.reduce((s, b) => s + b.value, 0),
});

const makeServices = (accounts: AccountSafe[], over: Omit<FakeOptions, "accounts"> = {}) =>
  fakeServices({ accounts, ...over });

describe("syncUser: fetch balances then write snapshot", () => {
  it("ok outcome writes a snapshot with totalUsd = sum of rows", async () => {
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([bal("BTC", 32000)])),
    });
    const { results } = await runSync(layer, "u1");
    expect(results[0]).toMatchObject({
      accountId: "a1",
      ok: true,
      snapshotId: "snap-a1",
      totalUsd: 32000,
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].input).toMatchObject({ totalUsd: 32000 });
    expect(writes[0].input.balances).toHaveLength(1);
  });

  it("the snapshot is stamped with the Effect clock, so hour bucketing follows the injected time", async () => {
    const { layer, writes } = makeServices([account({ id: "a1" })], {
      fetch: () => Effect.succeed(ok([bal("BTC", 1)])),
    });
    const at = Date.UTC(2026, 0, 2, 3, 59, 59);
    await Effect.gen(function* () {
      yield* TestClock.setTime(at);
      yield* syncWith(layer, "u1");
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(writes.map((w) => w.input.takenAt)).toEqual([at]);
  });

  it("an empty balance list (real liquidation) still writes an empty snapshot with zero total", async () => {
    // Empty is a legitimate answer and must be distinguishable from failure (which writes nothing).
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([])),
    });
    const { results } = await runSync(layer, "u1");
    expect(results[0]).toMatchObject({ accountId: "a1", ok: true, totalUsd: 0 });
    expect(writes).toHaveLength(1);
    expect(writes[0].input).toMatchObject({ totalUsd: 0 });
    expect(writes[0].input.balances).toHaveLength(0);
  });

  it("passes balance-level notes through per row and account-level Note[] at the top", async () => {
    const note = { title: "Locked", icon: "warning" as const, content: "held" };
    const withNote: Balance = { ...bal("BTC", 1), note };
    const accountNote = [{ title: "Unconfirmed", icon: "warning" as const, content: "pending" }];
    const { layer, writes } = makeServices([account()], {
      fetch: () =>
        Effect.succeed({
          status: "ok" as const,
          balances: [withNote, bal("ETH", 2)],
          totalUsd: 3,
          note: accountNote,
        }),
    });
    await runSync(layer, "u1");
    expect(writes[0].input.balances[0]?.note).toEqual(note);
    expect(writes[0].input.balances[1]?.note).toBeUndefined();
    expect(writes[0].input.note).toEqual(accountNote);
  });

  it("revalue hook changes values and recomputes totalUsd before the snapshot write", async () => {
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([bal("BTC", 32000)])),
      revalue: (_connectorId, balances) =>
        Effect.succeed(balances.map((b) => ({ ...b, value: b.value * 2 }))),
    });
    const { results } = await runSync(layer, "u1");
    expect(results[0]).toMatchObject({ ok: true, totalUsd: 64000 });
    expect(writes[0].input.totalUsd).toBe(64000);
  });

  it("revalue throwing keeps the original values and the provider's own total; the account stays ok", async () => {
    // The provider's total covers more than its rows, so a row sum would read 32000.
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed({ ...ok([bal("BTC", 32000)]), totalUsd: 32500 }),
      revalue: () => Effect.fail(depError("revalue", new Error("price down"))),
    });
    const { results } = await runSync(layer, "u1");
    expect(results[0]).toMatchObject({ ok: true, totalUsd: 32500 });
    expect(writes[0].input.totalUsd).toBe(32500);
    expect(writes[0].input.balances[0]?.usdValue).toBe(32000);
  });
});

describe("syncUser: missing credentials skip / failure isolation", () => {
  it("needs-credentials gives ok:false skipped:true with the missing-credentials reason and no snapshot", async () => {
    const { layer, writes } = makeServices([account({ id: "n" })], {
      fetch: () => Effect.succeed({ status: "needs-credentials" } as const),
    });
    const { results } = await runSync(layer, "u1");
    expect(results[0]).toMatchObject({
      accountId: "n",
      ok: false,
      skipped: true,
      skipReason: "missing-credentials",
    });
    expect(writes).toHaveLength(0);
  });

  it("a bad account does not block good ones; syncUser does not throw; only good accounts get snapshots", async () => {
    const good = account({ id: "good" });
    const bad = account({ id: "bad" });
    const { layer, writes } = makeServices([good, bad], {
      fetch: (acc) =>
        acc.id === "bad"
          ? Effect.fail(new UpstreamParseError({ upstream: "acme", where: "/boom" }))
          : Effect.succeed(ok([bal("BTC", 1)])),
    });
    const { results } = await runSync(layer, "u1");
    const byId = Object.fromEntries(results.map((r) => [r.accountId, r]));
    expect(byId.good.ok).toBe(true);
    expect(byId.bad).toMatchObject({ ok: false });
    expect(byId.bad.failure).toEqual({ tier: "parse", upstream: "acme" });
    expect(writes).toHaveLength(1);
    expect(writes[0].accountId).toBe("good");
  });
});

describe("structured logs (level + safe fields)", () => {
  it("success logs info, missing creds warning, failure error; fields carry only safe keys", async () => {
    const { log, entries } = capturingLogger();
    const { layer } = makeServices(
      [account({ id: "g" }), account({ id: "n" }), account({ id: "f", connectorId: "okx" })],
      {
        log,
        rawCreds: ["g", "n", "f"].map((id) => ({
          id,
          creds: JSON.stringify({ address: "addr-must-not-log", apiKey: "key-must-not-log" }),
        })),
        fetch: (acc) => {
          if (acc.id === "n") return Effect.succeed({ status: "needs-credentials" } as const);
          if (acc.id === "f")
            return Effect.fail(new UpstreamAuthError({ upstream: "acme", where: "/t" }));
          return Effect.succeed(ok([bal("BTC", 1)]));
        },
      },
    );
    await runSync(layer, "u1");
    const byMsg = (m: string) => entries.find((e) => e.msg === m);
    expect(byMsg("account synced")?.level).toBe("info");
    expect(byMsg("account synced")?.props).toMatchObject({ accountId: "g", connectorId: "manual" });
    expect(byMsg("account sync skipped: needs credentials")?.level).toBe("warning");
    expect(byMsg("account sync failed")?.level).toBe("error");
    expect(byMsg("account sync failed")?.props).toMatchObject({
      accountId: "f",
      reason: "UpstreamAuthError",
    });
    // No stored credential or address reaches any log line, on any path.
    expect(JSON.stringify(entries)).not.toMatch(/must-not-log/);
  });
});

// Backoff is tested on the Effect core: TestClock and controllable random need the Effect context.
//
// Pattern: fork, advance the fake clock, join; boundaries are asserted exactly.
describe("syncUser (Effect core): backoff retry (fetch only)", () => {
  // Fetch stub that fails the first failTimes calls, then succeeds.
  function flaky(makeErr: () => UpstreamError, failTimes: number) {
    let calls = 0;
    // Failures go through the error channel.
    const fetchBalances = (): Effect.Effect<FetchOutcome, UpstreamError> => {
      calls++;
      return calls <= failTimes ? Effect.fail(makeErr()) : Effect.succeed(ok([]));
    };
    return { fetchBalances, calls: () => calls };
  }

  // Runs an Effect on the fake clock: fork, advance generously, join. Cases needing exact timing fork themselves.
  const runWithClock = <A, E>(effect: Effect.Effect<A, E>, advanceMs = 100_000): Promise<A> =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect);
      yield* TestClock.adjust(Duration.millis(advanceMs));
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  it("uses Retry-After instead of exponential backoff: no retry at 1233ms, retry after 1234ms", async () => {
    const { fetchBalances, calls } = flaky(
      () => new UpstreamRateLimitError({ upstream: "acme", where: "/t", retryAfterMs: 1234 }),
      1,
    );
    const { layer } = makeServices([account()], { fetch: fetchBalances });
    await Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      // The first exponential step is 200ms; without Retry-After we'd have retried by now.
      yield* TestClock.adjust(Duration.millis(1233));
      expect(calls()).toBe(1);
      // Jitter adds at most baseMs (200ms).
      yield* TestClock.adjust(Duration.millis(400));
      const { results } = yield* Fiber.join(fiber);
      expect(calls()).toBe(2);
      expect(results[0].ok).toBe(true);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });

  it("backoff doubles per step: the second wait is 400ms, not another 200ms", async () => {
    // Jitter is additive (+0..baseMs), so each step is an interval; assert interval bounds, not points.
    //   call 2 in [200, 400]; call 3 in [600, 1000]. Call 3 not before 600 proves the doubling.
    const { fetchBalances, calls } = flaky(
      () => new UpstreamUnavailableError({ upstream: "acme", where: "/t" }), // no Retry-After: exponential
      2,
    );
    const { layer } = makeServices([account()], { fetch: fetchBalances });
    await Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      yield* TestClock.adjust(Duration.millis(199));
      expect(calls()).toBe(1); // first step is at least 200ms
      yield* TestClock.adjust(Duration.millis(201)); // t=400: call 2 has happened
      expect(calls()).toBe(2);
      yield* TestClock.adjust(Duration.millis(199)); // t=599: call 3 is earliest at 600
      expect(calls()).toBe(2);
      yield* TestClock.adjust(Duration.millis(401)); // t=1000: call 3 has happened
      yield* Fiber.join(fiber);
      expect(calls()).toBe(3);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });

  it("Retry-After longer than a wait may be: not retried early, the account fails rate-limited at once", async () => {
    const { fetchBalances, calls } = flaky(
      () => new UpstreamRateLimitError({ upstream: "acme", where: "/t", retryAfterMs: 30_000 }),
      1,
    );
    const { layer, writes } = makeServices([account()], { fetch: fetchBalances });
    await Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      // No virtual time passes: the verdict comes without waiting out any part of the hint.
      yield* TestClock.adjust(Duration.millis(0));
      const { results } = yield* Fiber.join(fiber);
      expect(calls()).toBe(1);
      expect(results[0]).toMatchObject({
        ok: false,
        failure: { tier: "rate-limited" },
        retryAfterMs: 30_000,
      });
      expect(writes).toHaveLength(0);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });

  it("exhausted retries give ok:false (isolated) and no snapshot", async () => {
    const { fetchBalances, calls } = flaky(
      () => new UpstreamUnavailableError({ upstream: "acme", where: "/t" }),
      99,
    );
    const { layer, writes } = makeServices([account()], { fetch: fetchBalances });
    const { results } = await runWithClock(syncWith(layer, "u1"));
    expect(results[0]).toMatchObject({ ok: false });
    expect(results[0].failure).toEqual({ tier: "unavailable", upstream: "acme" });
    expect(calls()).toBe(3); // RETRY_MAX_ATTEMPTS
    expect(writes).toHaveLength(0);
  });

  it("a non-retryable error (AUTH_FAILED) is not retried", async () => {
    const { fetchBalances, calls } = flaky(
      () => new UpstreamAuthError({ upstream: "acme", where: "/t" }),
      99,
    );
    const { layer } = makeServices([account()], { fetch: fetchBalances });
    const { results } = await runWithClock(syncWith(layer, "u1"));
    expect(results[0].ok).toBe(false);
    expect(calls()).toBe(1);
  });

  // attempt is counted by the schedule (recurs output + 1); account log fields are annotated once in syncAccount and survive the Schedule.
  it("retry log: attempt increments from 1 and carries the account context fields", async () => {
    const { log, entries } = capturingLogger();
    const { fetchBalances } = flaky(
      () => new UpstreamRateLimitError({ upstream: "acme", where: "/t", retryAfterMs: 300 }),
      2,
    );
    const { layer } = makeServices([account({ id: "a7", connectorId: "okx" })], {
      log,
      fetch: fetchBalances,
    });
    await runWithClock(syncWith(layer, "u1"));
    const retries = entries.filter((e) => e.msg === "provider call retrying");
    expect(retries.map((e) => e.props?.attempt)).toEqual([1, 2]);
    expect(retries[0]?.level).toBe("warning");
    expect(retries[0]?.props).toMatchObject({
      userId: "u1",
      accountId: "a7",
      connectorId: "okx",
      reason: "UpstreamRateLimitError",
      retryAfterMs: 300,
    });
  });
});

describe("syncUserStream: bounded concurrency", () => {
  // Each fetch waits on its own latch, so "how many are in flight" is read at points the test chooses, never by timing.
  it("at most SYNC_CONCURRENCY accounts in flight; each finished one lets exactly one more start", async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => account({ id: `a${i}` }));
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const result = await Effect.gen(function* () {
      const gates = new Map(
        yield* Effect.forEach(accounts, (a) =>
          Effect.map(Deferred.make<void>(), (gate) => [a.id, gate] as const),
        ),
      );
      const { layer, writes } = makeServices(accounts, {
        fetch: (acc) =>
          Effect.gen(function* () {
            started.push(acc.id);
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            yield* Deferred.await(gates.get(acc.id) as Deferred.Deferred<void>);
            inFlight--;
            return ok([]);
          }),
      });
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      const settle = Effect.repeat(Effect.yieldNow, { times: 50 });
      yield* settle;
      const firstWave = [...started];
      yield* Deferred.succeed(gates.get("a0") as Deferred.Deferred<void>, undefined);
      yield* settle;
      const afterOne = [...started];
      for (const gate of gates.values()) yield* Deferred.succeed(gate, undefined);
      const { results } = yield* Fiber.join(fiber);
      return { firstWave, afterOne, results, writes };
    }).pipe(Effect.runPromise);

    const ids = accounts.map((a) => a.id);
    expect(SYNC_CONCURRENCY).toBeLessThan(accounts.length);
    expect(result.firstWave).toEqual(ids.slice(0, SYNC_CONCURRENCY));
    expect(result.afterOne).toEqual(ids.slice(0, SYNC_CONCURRENCY + 1));
    expect(maxInFlight).toBe(SYNC_CONCURRENCY);
    expect(result.results).toHaveLength(10);
    expect(result.results.every((r) => r.ok)).toBe(true);
    expect(result.writes).toHaveLength(10);
  });
});

describe("syncUser (Effect core): fetch timeout", () => {
  it("a hung provider times out, retries as retryable, then gives ok:false after exhaustion", async () => {
    let calls = 0;
    const { layer, writes } = makeServices([account()], {
      fetch: () => {
        calls++;
        return Effect.never; // never resolves; only the timeout ends it
      },
    });
    await Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      // 3 attempts x 20s timeout + two backoffs; advance generously.
      yield* TestClock.adjust(Duration.millis(100_000));
      const { results } = yield* Fiber.join(fiber);
      expect(results[0].ok).toBe(false);
      expect(results[0].failure).toEqual({ tier: "unavailable", upstream: "manual" });
      expect(calls).toBe(3); // RETRY_MAX_ATTEMPTS
      expect(writes).toHaveLength(0);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });

  it("each attempt is timed separately: no timeout at 19.9s, timeout and retry after 20s", async () => {
    let calls = 0;
    const { layer } = makeServices([account()], {
      fetch: () => {
        calls++;
        return Effect.never;
      },
    });
    await Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(syncWith(layer, "u1"));
      yield* TestClock.adjust(Duration.millis(19_900));
      expect(calls).toBe(1); // FETCH_TIMEOUT_MS not reached
      // 20s timeout + 200 first backoff + 200 jitter ceiling = 20_400; advance to 20_500.
      yield* TestClock.adjust(Duration.millis(600));
      expect(calls).toBe(2);
      yield* Effect.forkChild(Fiber.interrupt(fiber)); // wrap up without waiting for the other two attempts
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });
});

// These pin the ordering contract: mint runs first, once, and its answer feeds both revalue and the snapshot write.
describe("syncAccount: mint and revalue ordering", () => {
  it("mint runs before revalue, and revalue receives mint's answer", async () => {
    const order: string[] = [];
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([bal("BTC", 100)])),
      mint: (balances) =>
        Effect.sync(() => {
          order.push("mint");
          return new Map(balances.map((b) => [b.tokenRef as string, `tk_${b.symbol}`]));
        }),
      revalue: (_connectorId, balances, idByRef) =>
        Effect.sync(() => {
          order.push("revalue");
          expect(idByRef.get("binance/issued:BTC")).toBe("tk_BTC");
          return balances;
        }),
    });

    await runSync(layer, "u1");
    expect(order).toEqual(["mint", "revalue"]);
    expect(writes[0].input.balances[0].tokenId).toBe("tk_BTC");
  });

  it("a round mints only once (the snapshot write does not recognise again)", async () => {
    let calls = 0;
    const { layer } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([bal("BTC", 100), bal("ETH", 50)])),
      mint: (balances) =>
        Effect.sync(() => {
          calls++;
          return new Map(balances.map((b) => [b.tokenRef as string, `tk_${b.symbol}`]));
        }),
    });

    await runSync(layer, "u1");
    expect(calls).toBe(1); // two holdings, one batched lookup
  });

  it("mint throwing still writes the snapshot (token_id empty), price falls back to the provider's, one warning logged", async () => {
    const { log, entries } = capturingLogger();
    const { layer, writes } = makeServices([account()], {
      log,
      fetch: () => Effect.succeed(ok([bal("BTC", 100)])),
      mint: () => Effect.fail(depError("mint", new Error("d1 down"))),
      revalue: (_connectorId, balances, idByRef) =>
        Effect.sync(() => {
          expect(idByRef.size).toBe(0); // empty map, not undefined
          return balances;
        }),
    });

    await runSync(layer, "u1");
    expect(writes).toHaveLength(1);
    expect(writes[0].input.balances[0].tokenId).toBeUndefined();
    expect(writes[0].input.totalUsd).toBe(100);
    expect(entries.some((e) => e.level === "warning" && e.msg.includes("mint failed"))).toBe(true);
  });

  it("a ref that can't be recognised stays out of the map: its token_id is empty, other rows unaffected", async () => {
    const { layer, writes } = makeServices([account()], {
      fetch: () => Effect.succeed(ok([bal("BTC", 100), bal("SCAM", 5)])),
      mint: () => Effect.succeed(new Map([["binance/issued:BTC", "tk_BTC"]])),
    });

    await runSync(layer, "u1");
    // Rows are told apart by usdValue (BTC=100 / SCAM=5).
    const rows = writes[0].input.balances;
    expect(rows.find((r) => r.usdValue === 100)?.tokenId).toBe("tk_BTC");
    expect(rows.find((r) => r.usdValue === 5)?.tokenId).toBeUndefined();
  });
});

describe("platformOf", () => {
  it("on-chain holdings: the namer is the chain they live on", () => {
    expect(platformOf("evm:1/contract:0xa0b8", "evm")).toBe("evm:1");
    expect(platformOf("evm:42161/contract:0xaf88", "evm")).toBe("evm:42161"); // same account across chains: one cell each
    expect(platformOf("bitcoin/native", "bitcoin")).toBe("bitcoin");
    expect(platformOf("solana/contract:EPjFWdd5", "solana")).toBe("solana");
  });

  it("venues: the namer is the venue itself (coincides with connectorId)", () => {
    expect(platformOf("binance/issued:USDC", "binance")).toBe("binance");
    expect(platformOf("okx/issued:BTC", "okx")).toBe("okx");
    expect(platformOf("hyperliquid/issued:ETH", "hyperliquid")).toBe("hyperliquid");
  });

  it("an unreadable string falls back to connectorId, never a half-built platform key", () => {
    expect(platformOf("nonsense", "binance")).toBe("binance");
    expect(platformOf("", "evm")).toBe("evm");
  });
});

describe("syncAccount: a wallet that blinks (real Binance upstream over a faked HttpClient)", () => {
  const T0 = Date.UTC(2026, 0, 1);
  const routes = (fapi: (nth: number) => Response) => {
    const hits = new Map<string, number>();
    const stub = httpStub((request) => {
      const path = request.url.pathname;
      const nth = hits.get(path) ?? 0;
      hits.set(path, nth + 1);
      if (path === "/api/v3/account")
        return jsonResponse({ balances: [{ asset: "BTC", free: "1", locked: "0" }] });
      if (path === "/api/v3/ticker/price")
        return jsonResponse([{ symbol: "BTCUSDT", price: "60000" }]);
      if (path === "/fapi/v2/account") return fapi(nth);
      if (path === "/dapi/v1/account") return jsonResponse({ assets: [], positions: [] });
      if (path.includes("/simple-earn/")) return jsonResponse({ rows: [], total: 0 });
      return jsonResponse([]);
    });
    return { stub, hits };
  };
  const futures = () =>
    jsonResponse({ totalMarginBalance: "500", maxWithdrawAmount: "500", positions: [] });
  const down = () => jsonResponse({}, { status: 503 });

  const binanceFetch =
    (stub: ReturnType<typeof httpStub>): FakeOptions["fetch"] =>
    (acc) =>
      binanceBalance
        .fetchBalances({
          account: {
            id: acc.id,
            label: acc.label,
            connectorId: "binance",
            creds: { apiKey: "k", secret: "s" },
          },
          creds: {},
        })
        .pipe(
          Effect.map(({ balances, note, unread, kept }) => ({
            status: "ok" as const,
            balances,
            totalUsd: balances.reduce((sum, b) => sum + b.value, 0),
            note,
            unread,
            kept,
          })),
          Effect.provide(Layer.merge(stub.layer, Layer.succeed(RateLimitScopeOverride, "none"))),
        );

  // Signing and the stub are real promises: the clock moves in small steps, each after letting
  // them settle, so the 20 s fetch timeout never fires while a reply is on its way.
  const runOnClock = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0 + 3_600_000);
      const fiber = yield* Effect.forkChild(effect);
      for (let step = 0; step < 100 && fiber.pollUnsafe() === undefined; step++) {
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        yield* TestClock.adjust(Duration.millis(250));
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  it("a futures blink is retried alone: the wallets that answered are not asked again", async () => {
    const { stub, hits } = routes((nth) => (nth === 0 ? down() : futures()));
    const { layer, writes } = makeServices([account({ connectorId: "binance" })], {
      fetch: binanceFetch(stub),
    });
    const { results } = await runOnClock(syncWith(layer, "u1"));
    expect(hits.get("/fapi/v2/account")).toBe(2);
    expect(hits.get("/api/v3/account")).toBe(1);
    expect(hits.get("/api/v3/ticker/price")).toBe(1);
    expect(results[0]).toMatchObject({ ok: true, totalUsd: 60_500 });
    expect(results[0].unread).toBeUndefined();
    expect(writes[0].input.totalUsd).toBe(60_500);
  });

  it("futures down through every try: the rest is stored, futures keep their last rows, and the result names the wallet", async () => {
    const { stub, hits } = routes(down);
    const lastEquity = {
      amount: 400,
      usdValue: 400,
      kind: "perp_equity" as const,
      platform: "binance",
      tokenId: "tok-usdt",
      meta: { withdrawable: 400, totalMarginUsed: 0, totalNtlPos: 0 },
    };
    const lastSpot = { amount: 2, usdValue: 100_000, kind: "spot" as const, tokenId: "tok-btc" };
    const { layer, writes } = makeServices([account({ connectorId: "binance" })], {
      fetch: binanceFetch(stub),
      latest: () => Effect.succeed({ takenAt: T0, balances: [lastSpot, lastEquity] }),
    });
    const { results } = await runOnClock(syncWith(layer, "u1"));
    expect(hits.get("/fapi/v2/account")).toBe(3);
    expect(hits.get("/api/v3/account")).toBe(1);
    // Fresh spot (1 BTC at 60,000) + the carried futures equity; the old spot row is not carried.
    expect(writes[0].input.balances.map((b) => [b.kind, b.amount, b.usdValue])).toEqual([
      ["spot", 1, 60_000],
      ["perp_equity", 400, 400],
    ]);
    expect(writes[0].input.totalUsd).toBe(60_400);
    expect(writes[0].input.note?.[0]?.content).toBe(
      "USDⓈ-M Futures — showing the last balances read",
    );
    expect(results[0]).toMatchObject({
      ok: true,
      unread: [
        {
          name: "USDⓈ-M Futures",
          since: T0,
          failure: { tier: "unavailable", upstream: "binance", status: 503 },
        },
      ],
    });
  });

  it("asked to read the futures wallet again: only futures is requested; the other wallets keep their last rows and none is reported unread", async () => {
    const { stub, hits } = routes(futures);
    const lastSpot = { amount: 2, usdValue: 100_000, kind: "spot" as const, tokenId: "tok-btc" };
    const fetchAll = binanceFetch(stub);
    const { layer, writes } = makeServices([account({ connectorId: "binance" })], {
      fetch: (acc, stored) =>
        (fetchAll?.(acc, stored) ?? Effect.die("no fetch")).pipe(
          Effect.provideService(FetchOnly, new Set(["perp"])),
        ),
      latest: () => Effect.succeed({ takenAt: T0, balances: [lastSpot] }),
    });
    const { results } = await runOnClock(syncWith(layer, "u1"));
    expect(hits.get("/fapi/v2/account")).toBe(1);
    expect(hits.get("/api/v3/account")).toBeUndefined();
    expect(hits.get("/sapi/v1/asset/get-funding-asset")).toBeUndefined();
    expect(writes[0].input.balances.map((b) => [b.kind, b.amount, b.usdValue])).toEqual([
      ["perp_equity", 500, 500],
      ["spot", 2, 100_000],
    ]);
    expect(results[0]).toMatchObject({ ok: true, totalUsd: 100_500 });
    expect(results[0].unread).toBeUndefined();
  });
});
