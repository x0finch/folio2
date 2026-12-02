import type { SyncRoundRecord } from "@folio/db";
import { Oracle } from "@folio/oracle";
import { SYNC_CONCURRENCY } from "@folio/sync";
import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_DEFAULT_MAX_ATTEMPTS, SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { syncRoundJob } from "@/lib/server/sync/round-job";
import { ROUND_RETENTION_MS, SYNC_ROUND_ACCOUNTS_PER_RUN } from "@/lib/server/sync/round-policy";
import { fanOutAllUsers } from "@/lib/server/sync/round-start";
import { syncRoundView } from "@/lib/server/sync/status";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { clearJobs } from "../_kit/ledger";
import { blockOutbound, json, stubOutbound } from "../_kit/outbound";
import { bodiesOf, captureQueue, consumeJob, tableKinds, takeRoundJobs } from "../_kit/queue";
import { call } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

// The `sync-round` job through the runner: sync the round's pending accounts a few at a time,
// record each as it finishes, close the round out with the follow-ups. Jobs come from the real
// sweep (not hand-built), so what it commits and what the handler accepts share one shape.

// Well-formed BTC addresses (they pass the connector's validation gate); balances are stubbed.
const BTC_ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const OTHER_BTC_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

const blockbook = (address: string) =>
  json({ address, balance: "150000000", unconfirmedBalance: "0" });

const addressOf = (url: string) => url.split("/api/v2/address/")[1]?.split("?")[0] ?? "";

const FOLLOW_UPS = ["prices", "daily-prices", "fx", "platforms", "defi-logos"];

describe("jobs/sync-round", () => {
  const USER = "h-jobs-consume";

  const consume = async (body: unknown, attempts = 1) =>
    (await consumeJob(body, { attempts })).outcome;

  const sweep = async (userIds = [USER]) => {
    const queue = captureQueue();
    await Effect.runPromise(queue.provide(fanOutAllUsers(userIds)));
    return takeRoundJobs();
  };

  const oneJob = async () => {
    const [job, ...rest] = await sweep();
    if (!job || rest.length > 0) throw new Error("expected exactly one round job");
    return job;
  };

  const cex = (label: string, userId = USER) =>
    db(userId).accounts.create({
      connectorId: "binance",
      label,
      creds: JSON.stringify({ apiKey: "k", secret: "s" }),
    });

  const bitcoin = (label = "cold", address = BTC_ADDRESS) =>
    db(USER).accounts.create({
      connectorId: "bitcoin",
      label,
      creds: JSON.stringify({ addressOrXpub: address }),
    });

  const roundOf = async (portfolioId: string, userId = USER) =>
    Option.getOrNull(await db(userId).syncRounds.get(portfolioId));

  beforeEach(async () => {
    blockOutbound();
    await clearJobs();
    await freshUser(USER);
    await freshUser(otherUser(USER));
    await db(USER).portfolios.ensureDefault();
  });

  it("one job per round: every account recorded, the round closes out and commits the follow-ups with it", async () => {
    const a = await cex("a");
    const b = await cex("b");
    const job = await oneJob();
    expect(job).toEqual({
      kind: "sync-round",
      userId: USER,
      portfolioId: job.portfolioId,
      roundId: job.roundId,
    });
    expect(await tableKinds()).toEqual([]);

    expect(await consume(job)).toEqual("done");

    const round = await roundOf(job.portfolioId);
    // Outbound cut off -> each account fails, but as a recorded failure, not a job retry.
    expect(round?.accounts[a.id]?.status).toBe("failed");
    expect(round?.accounts[b.id]?.status).toBe("failed");
    expect(round?.finishedAt).not.toBeNull();
    expect(round?.expiresAt).toBeGreaterThan(Date.now() + SYNC_ROUND_TTL_MS);
    expect(await tableKinds()).toEqual(FOLLOW_UPS);
  });

  it("one account failing upstream: the other still syncs, the failed one keeps the upstream's name, tier and status, and no snapshot", async () => {
    const good = await bitcoin("good", BTC_ADDRESS);
    const bad = await bitcoin("bad", OTHER_BTC_ADDRESS);
    const job = await oneJob();
    stubOutbound([
      [`/api/v2/address/${BTC_ADDRESS}`, () => blockbook(BTC_ADDRESS)],
      [`/api/v2/address/${OTHER_BTC_ADDRESS}`, () => json({ error: "address not found" }, 400)],
    ]);

    expect(await consume(job)).toEqual("done");

    const view = syncRoundView((await roundOf(job.portfolioId)) as SyncRoundRecord, Date.now());
    expect(view.statuses).toEqual({ [good.id]: "synced", [bad.id]: "failed" });
    expect(view.failed).toEqual([
      {
        accountId: bad.id,
        label: "bad",
        failure: { tier: "refused", upstream: "Blockbook", status: 400 },
      },
    ]);
    const latest = await db(USER).snapshots.latest();
    expect(latest.map((s) => s.snapshot.accountId)).toEqual([good.id]);
  });

  it("a failed BTC sync stores neither the address nor the upstream's path in the round the panel reads", async () => {
    const bad = await bitcoin("bad", OTHER_BTC_ADDRESS);
    const job = await oneJob();
    stubOutbound([
      [`/api/v2/address/${OTHER_BTC_ADDRESS}`, () => json({ error: "address not found" }, 400)],
    ]);

    expect(await consume(job)).toEqual("done");

    const [stored] = await sql<{ v: string }>(
      "SELECT v FROM user_cache WHERE user_id = ? AND k = ?",
      USER,
      `sync-round:${job.portfolioId}`,
    );
    expect(JSON.parse(stored?.v ?? "{}").accounts[bad.id].status).toBe("failed");
    expect(stored?.v).not.toContain(OTHER_BTC_ADDRESS);
    expect(stored?.v).not.toContain("/api/v2/address");
  });

  it("the source's account note is stored with the snapshot, for the account to show", async () => {
    const config = {
      host: "api.vault.example",
      path: "/v1/h/{page}",
      pagination: { type: "page" },
      rows: "data",
      fields: { symbol: "s", amount: "a" },
    };
    const acc = await db(USER).accounts.create({
      connectorId: "custom",
      label: "vault",
      creds: JSON.stringify({ config: JSON.stringify(config) }),
    });
    const job = await oneJob();
    stubOutbound([
      ["/v1/h/1", () => json({ data: [{ s: "ETH", a: "2" }] })],
      ["/v1/h/2", () => json({ unexpected: true })],
    ]);

    expect(await consume(job)).toEqual("done");

    const [latest] = await db(USER).snapshots.latest();
    expect(latest?.snapshot.accountId).toBe(acc.id);
    const notes: { title: string }[] = JSON.parse(latest?.snapshot.note ?? "[]");
    expect(notes.map((n) => n.title)).toEqual(["Some pages may not have been read"]);
  });

  // Revaluation uses the price table's prices (even stale ones) and doesn't go back to source.
  it("valuation uses prices already in the table, zero CoinGecko requests", async () => {
    await bitcoin();
    const job = await oneJob();
    const ids = await call(
      USER,
      Effect.flatMap(Oracle, (o) =>
        o.tokens.mint([{ ref: "bitcoin/native", seed: { symbol: "BTC" } }]),
      ),
    );
    const btc = ids.get("bitcoin/native");
    if (!btc) throw new Error("BTC not minted");
    stubOutbound([
      ["/simple/price", () => json({ bitcoin: { usd: 40_000, last_updated_at: 1_700_000_000 } })],
      ["/coins/markets", () => json([])],
    ]);
    await call(
      USER,
      Effect.flatMap(Oracle, (o) => o.tokens.refreshStale([btc])),
    );

    const outbound = stubOutbound([["/api/v2/address/", () => blockbook(BTC_ADDRESS)]]);
    expect(await consume(job)).toEqual("done");

    expect(outbound.calls.filter((u) => u.includes("coingecko"))).toEqual([]);
    const [latest] = await db(USER).snapshots.latest();
    expect(latest?.snapshot.totalUsd).toBe(60_000); // 1.5 BTC x 40k from the table
  });

  // At-least-once: the same job run twice, or one for a round since replaced, must not refetch.
  it("run again / round already replaced -> nothing pending, no outbound, still done", async () => {
    await cex("a");
    const job = await oneJob();
    await consume(job);
    await clearJobs();
    const outbound = blockOutbound();
    expect(await consume(job)).toEqual("done");
    expect(await consume({ ...job, roundId: "some-older-round" })).toEqual("done");
    expect(outbound.calls).toEqual([]);
    // The round finished once, so its follow-ups were committed once.
    expect(await tableKinds()).toEqual([]);
  });

  it("account deleted while queued -> recorded skipped, the round still closes out", async () => {
    const acc = await cex("a");
    const job = await oneJob();
    await db(USER).accounts.remove(acc.id);
    await consume(job);
    const round = await roundOf(job.portfolioId);
    expect(round?.accounts[acc.id]?.status).toBe("skipped");
    expect(round?.finishedAt).not.toBeNull();
  });

  describe("bounded concurrency through the real wiring", () => {
    // Every Blockbook call waits on its own latch, released by the test one at a time.
    it(`${SYNC_CONCURRENCY + 2} accounts in one round: at most ${SYNC_CONCURRENCY} fetches in flight, all settle`, async () => {
      const count = SYNC_CONCURRENCY + 2;
      for (let i = 0; i < count; i++) await bitcoin(`cold ${i}`);
      const job = await oneJob();
      const held: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.includes("/api/v2/address/")) throw new Error(`unexpected URL: ${url}`);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((release) => held.push(release));
        inFlight--;
        return blockbook(BTC_ADDRESS);
      });
      const until = async (done: () => boolean) => {
        while (!done()) await new Promise((r) => setImmediate(r));
      };

      const running = consume(job);
      await until(() => held.length === SYNC_CONCURRENCY);
      for (let released = 0; released < count; released++) {
        held[released]?.();
        await until(() => held.length >= Math.min(count, SYNC_CONCURRENCY + released + 1));
      }
      expect(await running).toBe("done");

      expect(maxInFlight).toBe(SYNC_CONCURRENCY);
      const round = await roundOf(job.portfolioId);
      expect(Object.values(round?.accounts ?? {}).map((a) => a.status)).toEqual(
        Array(count).fill("synced"),
      );
      expect(await db(USER).snapshots.latest()).toHaveLength(count);
    });
  });

  // Two users' sweeps used to interleave account by account in the queue; now each round is one job.
  it("two users: one job each, and running the first settles that user's whole round before the other's starts", async () => {
    const OTHER = otherUser(USER);
    await db(OTHER).portfolios.ensureDefault();
    await cex("a");
    await cex("b");
    await cex("c", OTHER);
    await cex("d", OTHER);

    const [first, second, ...rest] = await sweep([USER, OTHER]);
    expect(rest).toEqual([]);
    expect([first?.userId, second?.userId]).toEqual([USER, OTHER]);

    await consume(first);
    const mine = await roundOf(first?.portfolioId ?? "");
    const theirs = await roundOf(second?.portfolioId ?? "", OTHER);
    expect(mine?.finishedAt).not.toBeNull();
    expect(Object.values(theirs?.accounts ?? {}).map((a) => a.status)).toEqual([
      "pending",
      "pending",
    ]);
  });

  it(`more than ${SYNC_ROUND_ACCOUNTS_PER_RUN} pending -> one run takes ${SYNC_ROUND_ACCOUNTS_PER_RUN}, queues a run for the rest, which closes the round`, async () => {
    for (let i = 0; i <= SYNC_ROUND_ACCOUNTS_PER_RUN; i++) await cex(`cex ${i}`);
    const job = await oneJob();

    const first = await consumeJob(job);
    expect(first.outcome).toBe("done");
    const continued = bodiesOf(syncRoundJob, first.sent);
    expect(continued).toEqual([job]);
    const mid = await roundOf(job.portfolioId);
    const statuses = Object.values(mid?.accounts ?? {}).map((a) => a.status);
    expect(statuses.filter((s) => s === "pending")).toHaveLength(1);
    expect(mid?.finishedAt).toBeNull();
    expect(await tableKinds()).toEqual([]);

    expect((await consumeJob(continued[0])).outcome).toBe("done");
    const done = await roundOf(job.portfolioId);
    expect(done?.finishedAt).not.toBeNull();
    expect(Object.values(done?.accounts ?? {}).every((a) => a.status === "failed")).toBe(true);
    expect(await tableKinds()).toEqual(FOLLOW_UPS);
  });

  // The process stops mid-round (shutdown, crash): the next run of the same job syncs only what is still pending.
  it("a run stopped mid-round -> the next run fetches only the accounts still pending", async () => {
    const quick = await bitcoin("quick", BTC_ADDRESS);
    const slow = await bitcoin("slow", OTHER_BTC_ADDRESS);
    const job = await oneJob();
    const fetched: string[] = [];
    let quickSettled = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      const address = addressOf(url);
      fetched.push(address);
      // The slow account never answers in the first run.
      if (address === OTHER_BTC_ADDRESS && !quickSettled) return new Promise<Response>(() => {});
      return blockbook(address);
    });
    const stop = new AbortController();
    const firstRun = consumeJob(job, { signal: stop.signal });
    while ((await roundOf(job.portfolioId))?.accounts[quick.id]?.status !== "synced") {
      await new Promise((r) => setImmediate(r));
    }
    stop.abort("shutdown");
    expect((await firstRun).outcome).toBe("interrupted");
    const mid = await roundOf(job.portfolioId);
    expect(mid?.accounts[slow.id]?.status).toBe("pending");
    expect(mid?.finishedAt).toBeNull();

    quickSettled = true;
    fetched.length = 0;
    expect(await consume(job, 2)).toBe("done");

    expect(fetched).toEqual([OTHER_BTC_ADDRESS]);
    const round = await roundOf(job.portfolioId);
    expect(round?.accounts[slow.id]?.status).toBe("synced");
    expect(round?.finishedAt).not.toBeNull();
    const latest = await db(USER).snapshots.latest();
    expect(latest.map((s) => s.snapshot.accountId).sort()).toEqual([quick.id, slow.id].sort());
  });

  describe("failed jobs", () => {
    const boom = Effect.fail(new Error("database hiccup"));
    const fail = async (body: unknown, attempts: number) =>
      (await consumeJob(body, { attempts, run: boom })).outcome;

    it("retries remain -> retry, the accounts stay pending in the round", async () => {
      const acc = await cex("a");
      const job = await oneJob();
      expect(await fail(job, 1)).toBe("retry");
      expect((await roundOf(job.portfolioId))?.accounts[acc.id]?.status).toBe("pending");
    });

    // Without the give-up the round would stay pending until it read "interrupted". The job is still
    // buried, not deleted: a failed job must be visible.
    it("last attempt still fails -> give-up records every pending account failed, keeps settled ones, closes out with the follow-ups", async () => {
      const done = await cex("a");
      const left = await cex("b");
      const job = await oneJob();
      await db(USER).syncRounds.settle({
        portfolioId: job.portfolioId,
        roundId: job.roundId,
        accountId: done.id,
        status: "synced",
        ttlMs: SYNC_ROUND_TTL_MS,
      });

      expect(await fail(job, JOB_DEFAULT_MAX_ATTEMPTS)).toBe("buried");

      const round = await roundOf(job.portfolioId);
      expect(round?.accounts[done.id]?.status).toBe("synced");
      expect(round?.accounts[left.id]?.status).toBe("failed");
      expect(round?.accounts[left.id]?.failure).toEqual({ tier: "internal" });
      expect(round?.finishedAt).not.toBeNull();
      expect(await tableKinds()).toEqual(FOLLOW_UPS);
    });

    // The final attempt never finished (the process died): not run again, but the round still closes out.
    it("final attempt never finished -> not run again, give-up records the pending ones failed", async () => {
      const acc = await cex("a");
      const job = await oneJob();
      const outbound = blockOutbound();
      expect((await consumeJob(job, { attempts: JOB_DEFAULT_MAX_ATTEMPTS + 1 })).outcome).toBe(
        "buried",
      );
      expect(outbound.calls).toEqual([]);
      const round = await roundOf(job.portfolioId);
      expect(round?.accounts[acc.id]?.failure).toEqual({ tier: "internal" });
      expect(round?.finishedAt).not.toBeNull();
    });

    it("a buried round job delivered again -> no-op, no outbound, no rewrite", async () => {
      const acc = await cex("a");
      const job = await oneJob();
      await fail(job, JOB_DEFAULT_MAX_ATTEMPTS);
      const outbound = blockOutbound();
      expect(await consume(job)).toEqual("done");
      expect(outbound.calls).toEqual([]);
      expect((await roundOf(job.portfolioId))?.accounts[acc.id]?.failure).toEqual({
        tier: "internal",
      });
    });
  });

  // `sync-account` bodies the previous version queued (one per account) may still sit in the table
  // after a deploy, with the round document that version opened.
  describe("jobs queued before the deploy", () => {
    const oldRound = async (accounts: { id: string; label: string }[]) => {
      const pf = await db(USER).portfolios.ensureDefault();
      await db(USER).syncRounds.open({
        portfolioId: pf.id,
        roundId: "old-round",
        trigger: "cron",
        accounts,
        ttlMs: 210_000,
        retentionMs: ROUND_RETENTION_MS,
        jobs: [],
      });
      return pf.id;
    };
    const oldBody = (portfolioId: string, accountId: string) => ({
      kind: "sync-account",
      userId: USER,
      portfolioId,
      roundId: "old-round",
      accountId,
    });

    it("the first old body runs the whole round and closes it; the rest find nothing pending", async () => {
      const a = await bitcoin("a");
      const b = await bitcoin("b");
      const pf = await oldRound([a, b].map(({ id, label }) => ({ id, label })));
      const outbound = stubOutbound([["/api/v2/address/", () => blockbook(BTC_ADDRESS)]]);

      expect(await consume(oldBody(pf, a.id))).toBe("done");
      const round = await roundOf(pf);
      expect(round?.accounts[a.id]?.status).toBe("synced");
      expect(round?.accounts[b.id]?.status).toBe("synced");
      expect(round?.finishedAt).not.toBeNull();
      expect(await tableKinds()).toEqual(FOLLOW_UPS);

      const calls = outbound.calls.length;
      expect(await consume(oldBody(pf, b.id))).toBe("done");
      expect(outbound.calls.length).toBe(calls);
    });

    it("an old body that gives up closes its round with the pending ones failed", async () => {
      const a = await cex("a");
      const pf = await oldRound([{ id: a.id, label: a.label }]);
      const body = oldBody(pf, a.id);
      expect((await consumeJob(body, { attempts: JOB_DEFAULT_MAX_ATTEMPTS + 1 })).outcome).toBe(
        "buried",
      );
      const round = await roundOf(pf);
      expect(round?.accounts[a.id]?.status).toBe("failed");
      expect(round?.finishedAt).not.toBeNull();
    });
  });

  // A late-running job still owns its round: it renews the heartbeat before any upstream call, so
  // the panel shows "running" again rather than "interrupted".
  it("the heartbeat is renewed when a run starts, before the upstream answers", async () => {
    await bitcoin();
    const job = await oneJob();
    await sql(
      "UPDATE user_cache SET expires_at = ? WHERE user_id = ? AND k = ?",
      Date.now() + 1_000,
      USER,
      `sync-round:${job.portfolioId}`,
    );
    let release!: () => void;
    let reached = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      reached = true;
      await new Promise<void>((r) => {
        release = r;
      });
      return blockbook(BTC_ADDRESS);
    });
    const running = consume(job);
    while (!reached) await new Promise((r) => setImmediate(r));
    const seen = (await roundOf(job.portfolioId))?.expiresAt;
    release();
    await running;

    expect(seen).toBeGreaterThan(Date.now() + SYNC_ROUND_TTL_MS - 10_000);
  });
});
