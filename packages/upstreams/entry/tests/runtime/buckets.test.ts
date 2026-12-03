import type { UpstreamError } from "@folio/upstream-basic";
import { FetchMemo, FetchOnly } from "@folio/upstream-basic/ports";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { bestEffortVerdict, failedBucketsNote, fetchBuckets } from "../../src/runtime/buckets";

// Verdict for multi-bucket best-effort fetches, shared by binance / okx / bybit: each splits an account into isolated buckets fetched
// concurrently, and on failure must answer one question: fail the whole account, or degrade to a partial snapshot.
const err = (tag: string) => ({ _tag: tag }) as unknown as UpstreamError;
const AUTH = "UpstreamAuthError"; // permission not granted: waiting does not help
const SHAPE = "UpstreamParseError"; // upstream changed shape: waiting does not help
const LIMIT = "UpstreamRateLimitError"; // rate limited: waiting helps
const DOWN = "UpstreamUnavailableError"; // upstream down: waiting helps

const ok = (name: string) => ({ name, result: Result.succeed(name) });
const ko = (name: string, tag: string) => ({ name, result: Result.fail(err(tag)) });

describe("bestEffortVerdict", () => {
  it('partly failed and all are "waiting does not help": degrade, the failure list goes to the caller to build a note', () => {
    const v = bestEffortVerdict([ok("Trading"), ko("Savings", AUTH), ko("Staking", SHAPE)]);
    expect(Result.isSuccess(v)).toBe(true);
    if (Result.isSuccess(v)) expect(v.success.map((f) => f.name)).toEqual(["Savings", "Staking"]);
  });

  it("a transient failure next to a success degrades too: one blinking wallet doesn't fail the account", () => {
    const v = bestEffortVerdict([ko("Savings", AUTH), ko("Trading", LIMIT), ok("Funding")]);
    expect(Result.isSuccess(v)).toBe(true);
    if (Result.isSuccess(v)) expect(v.success.map((f) => f.name)).toEqual(["Savings", "Trading"]);
  });

  it("everything failed, transiently among others: fails with the rate-limit one (it may carry Retry-After for retry)", () => {
    const limit = err(LIMIT);
    const v = bestEffortVerdict([
      ko("Savings", AUTH),
      ko("Trading", DOWN),
      { name: "Funding", result: Result.fail(limit) },
    ]);
    expect(Result.isFailure(v)).toBe(true);
    if (Result.isFailure(v)) expect(v.failure).toBe(limit);
  });

  it('total failure (even if all are "waiting does not help"): whole failure, no empty snapshot', () => {
    // The whole key was revoked: degrading would write an empty snapshot wiping all the account's assets.
    const first = err(AUTH);
    const v = bestEffortVerdict([
      { name: "Trading", result: Result.fail(first) },
      ko("Funding", AUTH),
    ]);
    expect(Result.isFailure(v)).toBe(true);
    if (Result.isFailure(v)) expect(v.failure).toBe(first);
  });

  it("no buckets at all: best effort (an empty account is not a failure)", () => {
    const v = bestEffortVerdict([]);
    expect(Result.isSuccess(v)).toBe(true);
  });
});

describe("fetchBuckets", () => {
  const fail = (tag: string) => Effect.fail(err(tag));

  it("degrades: successes by name, failed buckets named by kind, transient ones' wallets left unread", async () => {
    const out = await Effect.runPromise(
      fetchBuckets(
        {
          Trading: Effect.succeed(1),
          Savings: fail(AUTH),
          Staking: fail(SHAPE),
          Funding: fail(DOWN),
        },
        { Trading: "spot", Savings: "earn", Staking: "earn", Funding: "funding" },
      ),
    );
    expect(out.ok).toEqual({ Trading: 1 });
    expect(out.failed).toEqual([
      { name: "Savings", wallet: "earn", auth: true, transient: false },
      { name: "Staking", wallet: "earn", auth: false, transient: false },
      { name: "Funding", wallet: "funding", auth: false, transient: true },
    ]);
    expect(out.unread.map(({ wallet, name }) => ({ wallet, name }))).toEqual([
      { wallet: "funding", name: "Funding" },
    ]);
    // Not retried or carried, yet still not read: the account must not pass as fully synced.
    expect(out.missed.map(({ wallet, name }) => ({ wallet, name }))).toEqual([
      { wallet: "earn", name: "Savings" },
      { wallet: "earn", name: "Staking" },
    ]);
  });

  it("with a memo, a bucket that succeeded on an earlier try is not run again; a failed one is", async () => {
    let tradingRuns = 0;
    let fundingRuns = 0;
    const buckets = {
      Trading: Effect.sync(() => ++tradingRuns),
      Funding: Effect.suspend(() => (++fundingRuns === 1 ? fail(DOWN) : Effect.succeed(7))),
    };
    const memo = new Map<string, unknown>();
    const twice = Effect.gen(function* () {
      yield* fetchBuckets(buckets, { Trading: "spot", Funding: "funding" });
      return yield* fetchBuckets(buckets, { Trading: "spot", Funding: "funding" });
    }).pipe(Effect.provideService(FetchMemo, memo));
    const second = await Effect.runPromise(twice);
    expect([tradingRuns, fundingRuns]).toEqual([1, 2]);
    expect(second.ok).toEqual({ Trading: 1, Funding: 7 });
    expect(second.unread).toEqual([]);
  });

  it("asked for some wallets: runs every bucket of those wallets, keeps the rest unasked, and stays partial when the asked ones fail", async () => {
    const runs: string[] = [];
    const bucket = (
      name: string,
      effect: Effect.Effect<number, UpstreamError> = Effect.succeed(1),
    ) =>
      Effect.suspend(() => {
        runs.push(name);
        return effect;
      });
    const out = await Effect.runPromise(
      fetchBuckets(
        {
          Spot: bucket("Spot"),
          "USD-M": bucket("USD-M", fail(LIMIT)),
          "COIN-M": bucket("COIN-M"),
          Earn: bucket("Earn"),
        },
        { Spot: "spot", "USD-M": "perp", "COIN-M": "perp", Earn: "earn" },
      ).pipe(Effect.provideService(FetchOnly, new Set(["perp"]))),
    );
    expect(runs).toEqual(["USD-M", "COIN-M"]);
    expect(out.ok).toEqual({ "COIN-M": 1 });
    expect(out.unread.map(({ wallet, name }) => ({ wallet, name }))).toEqual([
      { wallet: "perp", name: "USD-M" },
    ]);
    expect(out.kept).toEqual([
      { wallet: "spot", name: "Spot" },
      { wallet: "earn", name: "Earn" },
    ]);
  });

  it("asked only for wallets it doesn't have: reads everything rather than nothing", async () => {
    const out = await Effect.runPromise(
      fetchBuckets({ Spot: Effect.succeed(1) }, { Spot: "spot" }).pipe(
        Effect.provideService(FetchOnly, new Set(["perp"])),
      ),
    );
    expect(out.ok).toEqual({ Spot: 1 });
    expect(out.kept).toEqual([]);
  });
});

describe("failedBucketsNote", () => {
  it("names every failed bucket with what it means: carried, permission, or not read", () => {
    const failed = [
      { name: "Savings", wallet: "earn", auth: true, transient: false },
      { name: "Staking", wallet: "earn", auth: false, transient: false },
      { name: "Funding", wallet: "funding", auth: false, transient: true },
      { name: "Spot", wallet: "spot", auth: false, transient: true },
    ];
    expect(failedBucketsNote("Buckets not synced", failed)).toEqual({
      title: "Buckets not synced",
      icon: "warning",
      content:
        "Funding / Spot — showing the last balances read; Savings — check the API key's permissions; Staking — couldn't be read this round",
      failedWallets: [
        { wallet: "earn", name: "Savings", reason: "auth" },
        { wallet: "earn", name: "Staking", reason: "other" },
        { wallet: "funding", name: "Funding", reason: "transient" },
        { wallet: "spot", name: "Spot", reason: "transient" },
      ],
    });
  });

  it("one bucket of a wallet blinks and another fails for good: the whole wallet shows its last balances, said once", () => {
    // Its carried rows cover the wallet, so "couldn't be read" for the other bucket would contradict the screen.
    const failed = [
      { name: "Savings", wallet: "earn", auth: false, transient: true },
      { name: "Staking", wallet: "earn", auth: false, transient: false },
    ];
    expect(failedBucketsNote("Buckets not synced", failed)?.content).toBe(
      "Savings / Staking — showing the last balances read",
    );
  });
});
