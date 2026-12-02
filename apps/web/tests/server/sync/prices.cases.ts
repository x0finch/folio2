import { Database } from "@folio/db";
import { Oracle } from "@folio/oracle";
import { Effect, Result } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PRICES_IDS_PER_RUN } from "@/lib/server/jobs/constants";
import { decodeJob, type Job } from "@/lib/server/jobs/registry";
import { pricesJob } from "@/lib/server/prices/job";
import { db } from "../_kit/db";
import { createManualAccount } from "../_kit/manual-fns";
import { blockOutbound, json } from "../_kit/outbound";
import { bodiesOf, consumeJob } from "../_kit/queue";
import { call } from "../_kit/run";
import { seedAccount, seedSnapshot } from "../_kit/seed";
import { ticketOf } from "../_kit/ticket";
import { freshUser } from "../_kit/user";

// The queue's `prices` job, where held-token prices are fetched: batches of 100, at most 1000 ids per message.
// Outbound is counted on real fetches (the CoinGecko adapter really does the batching), not on fake upstream method calls.

describe("jobs/prices", () => {
  const USER = "h-jobs-prices";

  /** Runs one job and collects the follow-up jobs it enqueues. */
  const consume = (body: Job) => consumeJob(body);

  /** Builds n recognized coins (CoinGecko refs) that appear in the latest snapshot -- that is "held". */
  const hold = async (n: number): Promise<string[]> => {
    const refs = Array.from({ length: n }, (_, i) => `coingecko/issued:coin-${i}`);
    const ids = await call(
      USER,
      Effect.flatMap(Oracle, (o) =>
        o.tokens.mint(refs.map((ref, i) => ({ ref, seed: { symbol: `C${i}` } }))),
      ),
    );
    const tokenIds = refs.map((r) => ids.get(r)).filter((id) => id !== undefined);
    expect(tokenIds).toHaveLength(n);
    const acc = await seedAccount(USER, "w", "bitcoin");
    await seedSnapshot(
      USER,
      acc.id,
      Date.now(),
      tokenIds.map((tokenId) => ({ tokenId, amount: 1, usdValue: 10 })),
    );
    return tokenIds;
  };

  // Gives every asked coin id a price; `/coins/markets` (the metadata half) gets an empty list. `stubOutbound` only does
  // "fragment -> fixed response" but this must answer per the ids in the URL, so it spies itself.
  // `failFirst`: the first k calls to the same URL answer 503 (retryable) and the (k+1)th succeeds, so each adapter call uses up
  // its retries before succeeding: the worst-case outbound count of one message. `Infinity` = always down.
  const pricedUpstream = (opts: { failFirst?: number } = {}): { calls: string[] } => {
    const calls: string[] = [];
    const seen = new Map<string, number>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      const tries = (seen.get(url) ?? 0) + 1;
      seen.set(url, tries);
      if (tries <= (opts.failFirst ?? 0)) return json({ error: "down" }, 503);
      const u = new URL(url);
      if (u.pathname.endsWith("/simple/price")) {
        const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean);
        return json(
          Object.fromEntries(ids.map((id) => [id, { usd: 2, last_updated_at: 1_700_000_000 }])),
        );
      }
      if (u.pathname.endsWith("/coins/markets")) return json([]);
      throw new Error(`no answer prepared for this URL: ${url}`);
    });
    return { calls };
  };

  const count = (calls: readonly string[], path: string) =>
    calls.filter((u) => new URL(u).pathname.endsWith(path)).length;

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await db(USER).portfolios.ensureDefault();
  });

  it("250 held coins -> 3 price calls (batches of 100), written to the price table; nothing enqueued further", async () => {
    const tokenIds = await hold(250);
    const outbound = pricedUpstream();

    const { outcome, sent } = await consume({ kind: "prices", userId: USER });

    expect(outcome).toBe("done");
    expect(count(outbound.calls, "/simple/price")).toBe(3);
    expect(sent).toEqual([]);
    const priced = await call(
      USER,
      Effect.flatMap(Oracle, (o) => o.tokens.pricesOf(tokenIds)),
    );
    expect(priced.size).toBe(250);
    expect([...priced.values()].every((p) => p.unitPrice === 2 && !p.stale)).toBe(true);

    // Just refreshed -> all fresh; running again makes zero outbound calls (redelivery is free).
    const again = pricedUpstream();
    await consume({ kind: "prices", userId: USER });
    expect(count(again.calls, "/simple/price")).toBe(0);
  });

  it("writing held prices bumps the data version; a run that writes nothing doesn't", async () => {
    await hold(2);
    const version = () =>
      call(
        USER,
        Effect.flatMap(Database, (d) => d.dataVersion.get()),
      );
    const start = await version();

    pricedUpstream();
    await consume({ kind: "prices", userId: USER });
    const afterFirst = await version();
    expect(afterFirst).toBe(start + 1);

    // Still fresh: nothing fetched, nothing written.
    pricedUpstream();
    await consume({ kind: "prices", userId: USER });
    expect(await version()).toBe(afterFirst);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    try {
      pricedUpstream();
      await consume({ kind: "prices", userId: USER });
      expect(await version()).toBe(afterFirst + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("more than one message's ids -> refreshes the first 1000 itself, enqueues the rest in chunks", async () => {
    const n = PRICES_IDS_PER_RUN + 200;
    const tokenIds = await hold(n);
    const first = pricedUpstream();

    const { sent } = await consume({ kind: "prices", userId: USER });

    expect(count(first.calls, "/simple/price")).toBe(PRICES_IDS_PER_RUN / 100);
    expect(sent).toHaveLength(1);
    const [follow] = bodiesOf(pricesJob, sent);
    if (!follow?.tokenIds) throw new Error("no follow-up");
    expect(follow.tokenIds).toHaveLength(200);
    // The enqueued jobs pass their own schema (the runner can decode them).
    expect(Result.isSuccess(decodeJob(follow))).toBe(true);

    const second = pricedUpstream();
    const tail = await consume(follow);
    expect(tail.sent).toEqual([]); // the chunk-carrying message enqueues nothing further
    expect(count(second.calls, "/simple/price")).toBe(2);

    const priced = await call(
      USER,
      Effect.flatMap(Oracle, (o) => o.tokens.pricesOf(tokenIds)),
    );
    expect(priced.size).toBe(n);
    // Building 1200 coin rows + snapshots takes seconds; the code under test isn't slow.
  }, 30_000);

  // The cases above never fail upstream. This one makes every call use up its retries: first measure with an always-down upstream
  // how many attempts the adapter makes (how many times one URL is hit), then fail each URL's first (N - 1) attempts and succeed on
  // the Nth. 1000 coins -> (10 + 10) x N calls, and no more: retries stay per batch.
  it("worst case (every call uses up its retries) -> one message makes (10 + 10) x attempts calls", async () => {
    await hold(PRICES_IDS_PER_RUN);

    const down = pricedUpstream({ failFirst: Number.POSITIVE_INFINITY });
    const probe = await consume({ kind: "prices", userId: USER });
    expect(probe.outcome).toBe("done"); // upstream down isn't a message failure
    const [firstUrl] = down.calls;
    const attempts = down.calls.filter((u) => u === firstUrl).length;
    expect(attempts).toBeGreaterThan(1); // really retrying (otherwise this can't test what it means to)

    const flaky = pricedUpstream({ failFirst: attempts - 1 });
    const { outcome, sent } = await consume({ kind: "prices", userId: USER });
    expect(outcome).toBe("done");
    expect(sent).toEqual([]);
    const batches = PRICES_IDS_PER_RUN / 100;
    expect(count(flaky.calls, "/simple/price")).toBe(batches * attempts);
    expect(count(flaky.calls, "/coins/markets")).toBe(batches * attempts);
    // Building 1000 coin rows + a real wait for each call's backoff (from 250ms).
  }, 60_000);

  it("asks only for what is held now: the latest snapshot's coins above dust, plus manual holdings", async () => {
    const refs = ["coin-held", "coin-dust", "coin-sold"].map((id) => `coingecko/issued:${id}`);
    const ids = await call(
      USER,
      Effect.flatMap(Oracle, (o) =>
        o.tokens.mint(refs.map((ref, i) => ({ ref, seed: { symbol: `C${i}` } }))),
      ),
    );
    const idOf = (ref: string) => ids.get(ref) ?? "";
    const acc = await seedAccount(USER, "w", "bitcoin");
    await seedSnapshot(USER, acc.id, Date.now() - 2 * 60 * 60 * 1000, [
      { tokenId: idOf(refs[2]), amount: 1, usdValue: 50 },
    ]);
    await seedSnapshot(USER, acc.id, Date.now(), [
      { tokenId: idOf(refs[0]), amount: 1, usdValue: 10 },
      { tokenId: idOf(refs[1]), amount: 1, usdValue: 0.01 },
    ]);
    await createManualAccount(
      USER,
      "M",
      JSON.stringify([
        { symbol: "MAN", unitPrice: "1", amount: "3", ticket: ticketOf("coin-manual") },
      ]),
    );
    const outbound = pricedUpstream();

    expect((await consume({ kind: "prices", userId: USER })).outcome).toBe("done");

    const asked = outbound.calls
      .map((u) => new URL(u))
      .filter((u) => u.pathname.endsWith("/simple/price"))
      .flatMap((u) => (u.searchParams.get("ids") ?? "").split(","));
    expect(asked.sort()).toEqual(["coin-held", "coin-manual"]);
  });

  it("no holdings -> no calls at all, still done", async () => {
    const outbound = blockOutbound();
    const { outcome } = await consume({ kind: "prices", userId: USER });
    expect(outcome).toBe("done");
    expect(outbound.calls).toEqual([]);
  });

  it("a chunk over the per-run cap is rejected at decode", () => {
    const ids = (k: number) => Array.from({ length: k }, (_, i) => `t${i}`);
    const body = (k: number) => ({ kind: "prices", userId: USER, tokenIds: ids(k) });
    expect(Result.isSuccess(decodeJob(body(PRICES_IDS_PER_RUN)))).toBe(true);
    expect(Result.isFailure(decodeJob(body(PRICES_IDS_PER_RUN + 1)))).toBe(true);
  });
});
