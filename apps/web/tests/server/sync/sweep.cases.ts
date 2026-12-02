import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { ROUND_RETENTION_MS } from "@/lib/server/sync/round-policy";
import { fanOutAllUsers, startSyncRound } from "@/lib/server/sync/round-start";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { clearJobs } from "../_kit/ledger";
import { blockOutbound, type Outbound } from "../_kit/outbound";
import { captureQueue, tableKinds, takeRoundJobs } from "../_kit/queue";
import { call } from "../_kit/run";
import { freshUser } from "../_kit/user";

// The hourly sweep opens rounds per portfolio, each with its one job, and never runs them. This pins
// the shape of opening a round and that this step makes no upstream calls.

describe("sync/sweep (fan-out)", () => {
  const USER = "h-sync-sweep";
  let outbound: Outbound;
  let queue: ReturnType<typeof captureQueue>;

  const cex = (label: string) =>
    db(USER).accounts.create({
      connectorId: "binance",
      label,
      creds: JSON.stringify({ apiKey: "k", secret: "s" }),
    });

  const roundOf = async (portfolioId: string) => {
    const got = await db(USER).syncRounds.get(portfolioId);
    return Option.getOrNull(got);
  };

  const fanOut = () => Effect.runPromise(queue.provide(fanOutAllUsers([USER])));

  const openSingle = async (portfolioId: string, account: { id: string; label: string }) =>
    db(USER).syncRounds.open({
      portfolioId,
      roundId: "single",
      trigger: "manual",
      accounts: [{ id: account.id, label: account.label }],
      ttlMs: SYNC_ROUND_TTL_MS,
      retentionMs: ROUND_RETENTION_MS,
      jobs: [],
    });

  beforeEach(async () => {
    outbound = blockOutbound();
    queue = captureQueue();
    await clearJobs();
    await freshUser(USER);
  });

  it("one round per portfolio, each holding only its own accounts", async () => {
    const def = await db(USER).portfolios.ensureDefault();
    const watch = await db(USER).portfolios.create({ name: "Watchlist" });
    const here = await cex("In default");
    const there = await cex("In watchlist");
    await db(USER).portfolios.assignAccount(there.id, watch.id);

    await fanOut();

    const mine = await roundOf(def.id);
    const other = await roundOf(watch.id);
    expect(Object.keys(mine?.accounts ?? {})).toEqual([here.id]);
    expect(Object.keys(other?.accounts ?? {})).toEqual([there.id]);
    // The initiator is recorded on the round header: the panel must be able to say "this round ran on schedule".
    expect(mine?.trigger).toBe("cron");
    expect(other?.trigger).toBe("cron");
  });

  it("one sync-round job per round, committed with it; follow-ups wait for the rounds to finish", async () => {
    const def = await db(USER).portfolios.ensureDefault();
    const watch = await db(USER).portfolios.create({ name: "Watchlist" });
    await cex("In default");
    const there = await cex("In watchlist");
    await db(USER).portfolios.assignAccount(there.id, watch.id);

    const result = await fanOut();

    const mine = await roundOf(def.id);
    const other = await roundOf(watch.id);
    const byPortfolio = (a: { portfolioId: string }, b: { portfolioId: string }) =>
      a.portfolioId.localeCompare(b.portfolioId);
    expect((await takeRoundJobs()).sort(byPortfolio)).toEqual(
      [
        { kind: "sync-round", userId: USER, portfolioId: def.id, roundId: mine?.roundId },
        { kind: "sync-round", userId: USER, portfolioId: watch.id, roundId: other?.roundId },
      ].sort(byPortfolio),
    );
    expect(await tableKinds()).toEqual([]);
    expect(queue.sent).toEqual([]);
    expect(queue.wakes.count).toBe(2);
    expect(result).toEqual({ users: 1, accounts: 2, failed: 0, jobs: 2 });
    // The round is open and not closed out: closing out is its job's work.
    expect(mine?.finishedAt).toBeNull();
  });

  // Prices, fx and the rest are hourly for every user, synced accounts or not.
  it("nothing to sync -> no round job, so the follow-ups are sent now", async () => {
    await db(USER).portfolios.ensureDefault();
    await db(USER).accounts.create({ connectorId: "manual", label: "Manual", creds: null });

    const result = await fanOut();

    expect(await takeRoundJobs()).toEqual([]);
    expect(queue.sent.map((m) => m.job)).toEqual([
      { kind: "prices", userId: USER },
      { kind: "daily-prices", userId: USER },
      { kind: "fx", userId: USER },
      { kind: "platforms", userId: USER },
      { kind: "defi-logos", userId: USER },
    ]);
    expect(result).toEqual({ users: 1, accounts: 0, failed: 0, jobs: 5 });
  });

  // The whole point: a sweep never touches the upstream.
  it("fan-out makes no upstream calls", async () => {
    await db(USER).portfolios.ensureDefault();
    await cex("a");
    await cex("b");
    await fanOut();
    expect(await takeRoundJobs()).toHaveLength(1);
    expect(outbound.calls).toEqual([]);
  });

  // The user is syncing by hand: opening a round is idempotent and returns that round as is, so the
  // sweep yields, or two runs would hit the upstream for the same accounts.
  it("live round still there -> the sweep doesn't barge in, adds no job for it", async () => {
    const def = await db(USER).portfolios.ensureDefault();
    await cex("Binance spot");
    const manualRound = await call(USER, queue.provide(startSyncRound({ auto: false })));
    if (manualRound.round == null) throw new Error("manual open returned no round");
    await clearJobs();

    await fanOut();

    const back = await roundOf(def.id);
    expect(back?.roundId).toBe(manualRound.round.roundId);
    expect(back?.trigger).toBe("manual");
    expect(await takeRoundJobs()).toEqual([]);
  });

  // A live round holds only one account (a sync from the detail sidebar): the sweep can't skip the
  // whole portfolio, or the rest would miss this hour's snapshot. Pull the missing ones into that
  // round with a job for it; the one already there isn't touched.
  it("a live round holds only one account -> pull the rest into that round, one job for it", async () => {
    const def = await db(USER).portfolios.ensureDefault();
    const busy = await cex("Syncing alone");
    const other = await cex("The rest");
    expect((await openSingle(def.id, busy)).opened).toBe(true);

    const result = await fanOut();

    const back = await roundOf(def.id);
    expect(back?.roundId).toBe("single");
    expect(back?.accounts[other.id]?.status).toBe("pending");
    expect(back?.accounts[busy.id]?.status).toBe("pending");
    expect((await takeRoundJobs()).map((j) => j.roundId)).toEqual(["single"]);
    expect(result.accounts).toBe(1);
  });

  // Rounds already opened keep their jobs (they were committed together), so nothing needs undoing;
  // the failing portfolio leaves no round behind.
  it("a later portfolio's round blows up on open -> earlier rounds keep their jobs, the failed one leaves no round; this user counts as failed", async () => {
    await db(USER).portfolios.ensureDefault();
    const watch = await db(USER).portfolios.create({ name: "Watchlist" });
    await cex("In default");
    const there = await cex("In watchlist");
    await db(USER).portfolios.assignAccount(there.id, watch.id);
    const order = (await db(USER).portfolios.list()).map((p) => p.id);
    const [first, last] = [order[0], order[order.length - 1]];
    if (!first || !last || first === last) throw new Error("need two portfolios");
    await sql(
      "CREATE FUNCTION fail_open_last() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'database down'; END $$ LANGUAGE plpgsql",
    );
    await sql(
      `CREATE TRIGGER fail_open_last BEFORE INSERT ON user_cache FOR EACH ROW WHEN (NEW.k LIKE '%${last}%') EXECUTE FUNCTION fail_open_last()`,
    );
    try {
      const result = await fanOut();
      expect(result).toMatchObject({ users: 1, failed: 1, jobs: 0 });
    } finally {
      await sql("DROP TRIGGER fail_open_last ON user_cache");
      await sql("DROP FUNCTION fail_open_last()");
    }

    const opened = await roundOf(first);
    expect(opened?.trigger).toBe("cron");
    expect(opened?.finishedAt).toBeNull();
    expect((await takeRoundJobs()).map((j) => j.roundId)).toEqual([opened?.roundId]);
    expect(await roundOf(last)).toBeNull();
  });

  // A round opened over an empty portfolio is finished on the spot: no job would ever close it.
  it("an empty portfolio's round closes out on the spot, no job", async () => {
    const def = await db(USER).portfolios.ensureDefault();
    await fanOut();
    const back = await roundOf(def.id);
    expect(back?.accounts).toEqual({});
    expect(back?.finishedAt).not.toBeNull();
    expect(await takeRoundJobs()).toEqual([]);
  });
});
