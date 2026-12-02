import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { handleGetSyncRound } from "@/lib/server/sync/get-round";
import { ROUND_RETENTION_MS } from "@/lib/server/sync/round-policy";
import { startSyncRound } from "@/lib/server/sync/round-start";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { clearJobs } from "../_kit/ledger";
import { blockOutbound, type Outbound } from "../_kit/outbound";
import { captureQueue, consumeJob, tableKinds, takeRoundJobs } from "../_kit/queue";
import { call } from "../_kit/run";
import { freshUser } from "../_kit/user";

// Starting and reading a round, against a real database: correctness hinges on which accounts enter
// the round, on both sides computing the same key, and on the round and its job committing together.

describe("sync/round", () => {
  const USER = "h-sync-round";
  let outbound: Outbound;
  let queue: ReturnType<typeof captureQueue>;

  const cex = (label: string) =>
    db(USER).accounts.create({
      connectorId: "binance",
      label,
      creds: JSON.stringify({ apiKey: "k", secret: "s" }),
    });

  const manual = (label: string) =>
    db(USER).accounts.create({ connectorId: "manual", label, creds: null });

  // Non-null on the assertion side: these cases can't produce a row deleted between two statements.
  const start = async (auto = false, portfolioId?: string) => {
    const out = await call(USER, queue.provide(startSyncRound({ portfolioId, auto })));
    if (out.round == null) throw new Error("start returned no round — the row vanished mid-test?");
    return { opened: out.opened, round: out.round };
  };

  const read = (portfolioId: string) => call(USER, handleGetSyncRound({ portfolioId }));

  const openLive = async (accountIds: { id: string; label: string }[]) => {
    const pf = await db(USER).portfolios.ensureDefault();
    await db(USER).syncRounds.open({
      portfolioId: pf.id,
      roundId: "single",
      trigger: "manual",
      accounts: accountIds,
      ttlMs: SYNC_ROUND_TTL_MS,
      retentionMs: ROUND_RETENTION_MS,
      jobs: [],
    });
    return pf;
  };

  const runRoundJobs = async () => {
    for (const job of await takeRoundJobs()) {
      expect((await consumeJob(job)).outcome).toBe("done");
    }
  };

  beforeEach(async () => {
    outbound = blockOutbound();
    queue = captureQueue();
    await clearJobs();
    await freshUser(USER);
  });

  describe("opening a round", () => {
    it("list = in the current portfolio, active, non-manual -- same criterion as the page header summary", async () => {
      const live = await cex("Binance spot");
      const archived = await cex("Old account");
      await db(USER).accounts.setArchived(archived.id, true);
      await manual("Manual");

      const { round, opened } = await start();
      expect(opened).toBe(true);
      expect(Object.keys(round.accounts)).toEqual([live.id]);
      expect(round.accounts[live.id]).toEqual({ label: "Binance spot", status: "pending" });
      expect(round.trigger).toBe("manual");
      expect(round.finishedAt).toBeNull();
    });

    it("accounts in another portfolio don't enter this round", async () => {
      const here = await cex("In default");
      const there = await cex("In watchlist");
      const watch = await db(USER).portfolios.create({ name: "Watchlist" });
      await db(USER).portfolios.assignAccount(there.id, watch.id);

      const mine = await start();
      expect(Object.keys(mine.round.accounts)).toEqual([here.id]);
      const other = await start(false, watch.id);
      expect(Object.keys(other.round.accounts)).toEqual([there.id]);
    });

    it("heartbeat = the moment of opening + the round TTL", async () => {
      await cex("Binance spot");
      const before = Date.now();
      const { round } = await start();
      expect(round.expiresAt).toBeGreaterThanOrEqual(before + SYNC_ROUND_TTL_MS);
      expect(ROUND_RETENTION_MS).toBeGreaterThan(SYNC_ROUND_TTL_MS);
    });
  });

  describe("reading a round", () => {
    it("this portfolio never opened one -> null (not an empty round)", async () => {
      const pf = await db(USER).portfolios.ensureDefault();
      expect(await read(pf.id)).toBeNull();
    });

    it("a just-opened round -> running, x / N starts at 0, the first one is syncing", async () => {
      await cex("Binance spot");
      await cex("Kraken");
      await start();

      const pf = await db(USER).portfolios.ensureDefault();
      const view = await read(pf.id);
      expect(view?.state).toBe("running");
      expect(view?.total).toBe(2);
      expect(view?.settled).toBe(0);
      expect(view?.synced).toBe(0);
      expect(view?.failed).toEqual([]);
      expect(view?.current).toBe("Binance spot");
    });

    // Opening falls back to the default portfolio for a bad id; reading doesn't resolve, it reads the
    // key directly (the 1.5s-polled path), and the key is user-scoped so a bad id only reads empty.
    it("opening with a bad id lands on the default portfolio; reading with the real id finds it, with the bad id finds empty", async () => {
      await cex("Binance spot");
      const opened = await start(false, "pf-never-existed");
      const def = await db(USER).portfolios.ensureDefault();
      expect(opened.round.portfolioId).toBe(def.id);
      expect((await read(def.id))?.roundId).toBe(opened.round.roundId);
      expect(await read("pf-also-nonsense")).toBeNull();
    });
  });

  // `POST /api/sync`: open a round with its one job, return at once, no upstream calls. The job runs
  // in the worker (here: the runner, by hand; outbound is cut off, so the account with keys fails).
  describe("manual / automatic rounds (startSyncRound)", () => {
    it("opening commits one sync-round job with the round and wakes the worker; no follow-ups yet, no upstream calls", async () => {
      await cex("Binance spot");
      await cex("Kraken");

      const { round, opened } = await start();

      expect(opened).toBe(true);
      expect(outbound.calls).toEqual([]);
      expect(await tableKinds()).toEqual(["sync-round"]);
      expect(await takeRoundJobs()).toEqual([
        {
          kind: "sync-round",
          userId: USER,
          portfolioId: round.portfolioId,
          roundId: round.roundId,
        },
      ]);
      expect(queue.sent).toEqual([]);
      expect(queue.wakes.count).toBe(1);
      expect(round.finishedAt).toBeNull();
      expect(Object.values(round.accounts).map((x) => x.status)).toEqual(["pending", "pending"]);
    });

    it("after its job runs -> every account recorded, three tiers split correctly, the round closes out and queues the follow-ups", async () => {
      const willFail = await cex("Binance spot");
      const noKeys = await db(USER).accounts.create({
        connectorId: "binance",
        label: "No key yet",
        creds: null,
      });

      const { round } = await start();
      await runRoundJobs();

      const view = await read(round.portfolioId);
      expect(view?.state).toBe("done");
      expect(view?.settled).toBe(2);
      expect(view?.needsKeys).toBe(1);
      expect(view?.failed.map((f) => f.accountId)).toEqual([willFail.id]);
      // The fixture's secret is stored unsealed, so reading the creds fails: our own step, no upstream.
      expect(view?.failed[0]?.failure).toEqual({ tier: "internal" });
      expect(view?.synced).toBe(0);
      expect(view?.statuses).toEqual({ [willFail.id]: "failed", [noKeys.id]: "needs-keys" });
      // A per-account failure isn't "the whole round failed to start", so that field stays empty.
      expect(view?.error).toBeNull();
      // Snapshot readers run after the round, not on a guessed delay.
      expect(await tableKinds()).toEqual([
        "prices",
        "daily-prices",
        "fx",
        "platforms",
        "defi-logos",
      ]);
    });

    // A second device clicks sync / a double click: it gets the same round and no second job.
    it("live round still there -> returned as is, no more jobs", async () => {
      await cex("Binance spot");
      const first = await start();
      await takeRoundJobs();

      const second = await start();

      expect(second.opened).toBe(false);
      expect(second.round.roundId).toBe(first.round.roundId);
      expect(await tableKinds()).toEqual([]);
      expect(queue.wakes.count).toBe(1);
    });

    // A live round holds only one account (a sync from the detail sidebar): the full round mustn't
    // just yield, or the rest are missed. Pull the missing ones into that round, with a job for it.
    it("a live round holds only one account -> pull the rest into that round, one job for it", async () => {
      const busy = await cex("Syncing alone");
      const other = await cex("The rest");
      await openLive([{ id: busy.id, label: busy.label }]);

      const { opened, round } = await start();

      expect(opened).toBe(false);
      expect(round.roundId).toBe("single");
      expect(round.accounts[other.id]?.status).toBe("pending");
      expect(round.accounts[busy.id]?.status).toBe("pending");
      expect((await takeRoundJobs()).map((j) => j.roundId)).toEqual(["single"]);
    });

    it("automatic round hits a single-account round -> pulled-in ones just synced are recorded skipped", async () => {
      const busy = await cex("Syncing alone");
      const fresh = await cex("Just synced");
      const stale = await cex("Long unsynced");
      await db(USER).snapshots.write(fresh.id, { takenAt: Date.now(), totalUsd: 1, balances: [] });
      await openLive([{ id: busy.id, label: busy.label }]);

      const { round } = await start(true);

      expect(round.roundId).toBe("single");
      expect(round.accounts[fresh.id]?.status).toBe("skipped");
      expect(round.accounts[stale.id]?.status).toBe("pending");
      expect(round.accounts[busy.id]?.status).toBe("pending");
      expect(await takeRoundJobs()).toHaveLength(1);
    });

    // The outbox guarantee replaces every "enqueue failed" cleanup: no job, no round (and no half-joined one).
    describe("the job insert fails", () => {
      const refuseJobs = async <A>(run: () => Promise<A>) => {
        await sql(
          "CREATE FUNCTION refuse_job() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'jobs down'; END $$ LANGUAGE plpgsql",
        );
        await sql(
          "CREATE TRIGGER refuse_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION refuse_job()",
        );
        try {
          return await run();
        } finally {
          await sql("DROP TRIGGER refuse_job ON jobs");
          await sql("DROP FUNCTION refuse_job()");
        }
      };

      it("opening -> the request fails and no round exists", async () => {
        await cex("Binance spot");
        const exit = await refuseJobs(() =>
          call(USER, Effect.exit(queue.provide(startSyncRound({ auto: false })))),
        );
        expect(exit._tag).toBe("Failure");
        const pf = await db(USER).portfolios.ensureDefault();
        expect(Option.isNone(await db(USER).syncRounds.get(pf.id))).toBe(true);
        expect(queue.wakes.count).toBe(0);
      });

      it("joining a live round -> the live round is left exactly as it was", async () => {
        const busy = await cex("Syncing alone");
        const other = await cex("The rest");
        const pf = await openLive([{ id: busy.id, label: busy.label }]);
        const before = Option.getOrThrow(await db(USER).syncRounds.get(pf.id));

        const exit = await refuseJobs(() =>
          call(USER, Effect.exit(queue.provide(startSyncRound({ auto: false })))),
        );

        expect(exit._tag).toBe("Failure");
        const after = Option.getOrThrow(await db(USER).syncRounds.get(pf.id));
        expect(after).toEqual(before);
        expect(after.accounts[other.id]).toBeUndefined();
      });
    });

    it("empty portfolio -> closes out on the spot, no job", async () => {
      await manual("Manual");
      const { round } = await start();
      expect(round.finishedAt).not.toBeNull();
      expect(await tableKinds()).toEqual([]);
      expect(queue.wakes.count).toBe(0);
    });

    // The automatic round skips by freshness: an account with a snapshot within the hour enters as
    // skipped and is never fetched. The manual round never skips.
    it("automatic round skips just-synced accounts; manual round forces all", async () => {
      const fresh = await cex("Just synced");
      const stale = await cex("Long unsynced");
      await db(USER).snapshots.write(fresh.id, {
        takenAt: Date.now(),
        totalUsd: 100,
        balances: [],
      });

      const auto = await start(true);
      expect(auto.round.accounts[fresh.id]?.status).toBe("skipped");
      expect(auto.round.accounts[stale.id]?.status).toBe("pending");
      await runRoundJobs();
      const autoView = await read(auto.round.portfolioId);
      expect(autoView?.state).toBe("done");
      expect(autoView?.skipped).toBe(1);
      expect(autoView?.failed.map((f) => f.accountId)).toEqual([stale.id]);
      await clearJobs();

      const manualRound = await start(); // the previous round closed out, so one can open
      expect(manualRound.opened).toBe(true);
      expect(Object.values(manualRound.round.accounts).map((a) => a.status)).toEqual([
        "pending",
        "pending",
      ]);
      expect(await takeRoundJobs()).toHaveLength(1);
    });

    // A future timestamp (clock skew) counts as fresh; all fresh -> nothing to run -> closes out on the spot.
    it("automatic round with everything fresh -> closes out on the spot, no job", async () => {
      const future = await cex("Clock skewed to future");
      await db(USER).snapshots.write(future.id, {
        takenAt: Date.now() + 60 * 60 * 1000,
        totalUsd: 100,
        balances: [],
      });

      const { round } = await start(true);

      expect(round.finishedAt).not.toBeNull();
      expect(round.accounts[future.id]?.status).toBe("skipped");
      expect(await tableKinds()).toEqual([]);
    });

    // A job from the previous round that runs after the new round opened: it does nothing.
    it("a previous round's job can't write into the new round", async () => {
      await cex("Binance spot");
      const stale = await start();
      const [staleJob] = await takeRoundJobs();
      await db(USER).syncRounds.abandon({
        portfolioId: stale.round.portfolioId,
        roundId: stale.round.roundId,
        failure: { tier: "internal" },
        retentionMs: 1_000,
        jobs: [],
      });
      const fresh = await start();
      expect(fresh.opened).toBe(true);

      expect((await consumeJob(staleJob)).outcome).toBe("done");

      const view = await read(fresh.round.portfolioId);
      expect(view?.roundId).toBe(fresh.round.roundId);
      expect(view?.settled).toBe(0);
      expect(view?.state).toBe("running");
    });
  });
});
