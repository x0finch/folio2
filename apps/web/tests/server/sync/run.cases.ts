import { NotFound } from "@folio/db";
import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { runForUser } from "@/lib/server/runtime";
import { startSyncRound } from "@/lib/server/sync/round-start";
import { handleSyncAccount, SyncAccountInput, type SyncAccountStart } from "@/lib/server/sync/run";
import { db } from "../_kit/db";
import { clearJobs } from "../_kit/ledger";
import { blockOutbound, json, stubOutbound } from "../_kit/outbound";
import { captureQueue, consumeJob, tableKinds, takeRoundJobs } from "../_kit/queue";
import { failureOf } from "../_kit/run";
import { seedManualAccount } from "../_kit/seed";
import { freshUser, otherUser } from "../_kit/user";

describe("sync/run", () => {
  // The job it commits carries a userId, filled by the assembly point via `jobBodiesForUser`; the handler takes no userId.
  // This runs the kernel `runForUser` beneath `runEffect`; the job lands in the real `jobs` table, and the worker's wake-up in a fake queue.
  const USER = "h-sync-run";
  let queue: ReturnType<typeof captureQueue>;

  const run = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
    // biome-ignore lint/suspicious/noExplicitAny: same shape as the production assembly point; the kernel fills in the handler's R
    runForUser(userId, queue.provide(effect) as any) as Promise<A>;

  const exitOf = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
    run(userId, Effect.exit(effect));

  beforeEach(async () => {
    blockOutbound();
    queue = captureQueue();
    await clearJobs();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("syncAccount", () => {
    it('manual account -> skipped, reason "no upstream", no outbound call at all', async () => {
      const outbound = blockOutbound();
      const acc = await seedManualAccount(USER, "Manual", {
        symbol: "BTC",
        unitPrice: 1,
        amount: 1,
      });

      const out = await run(USER, handleSyncAccount({ accountId: acc.id }));

      expect(out).toEqual({
        queued: false,
        result: { accountId: acc.id, ok: false, skipped: true, skipReason: "manual" },
      });
      expect(outbound.calls).toEqual([]);
      expect(await tableKinds()).toEqual([]);
    });

    it("account doesn't exist -> NotFound, no request sent", async () => {
      const outbound = blockOutbound();

      const exit = await exitOf(USER, handleSyncAccount({ accountId: "no-such-account" }));

      expect(failureOf(exit)).toBeInstanceOf(NotFound);
      expect(outbound.calls).toEqual([]);
    });

    it("account belongs to someone else -> NotFound, no request sent", async () => {
      const outbound = blockOutbound();
      const theirs = await seedManualAccount(otherUser(USER), "Theirs", {
        symbol: "BTC",
        unitPrice: 1,
        amount: 1,
      });

      const exit = await exitOf(USER, handleSyncAccount({ accountId: theirs.id }));

      expect(failureOf(exit)).toBeInstanceOf(NotFound);
      expect(outbound.calls).toEqual([]);
    });

    it('CEX account with incomplete credentials -> skipped, reason "credentials not filled in", distinguishable from a manual account', async () => {
      // Both are skipped but only this one has a next action (finish the credentials), so the UI must tell them apart.
      const acc = await db(USER).accounts.create({
        connectorId: "binance",
        label: "Binance",
        creds: JSON.stringify({ apiKey: "only half" }),
      });

      const out = await run(USER, handleSyncAccount({ accountId: acc.id }));

      expect(out).toEqual({
        queued: false,
        result: {
          accountId: acc.id,
          ok: false,
          skipped: true,
          skipReason: "missing-credentials",
        },
      });
    });

    it("incomplete credentials -> no upstream call, no job", async () => {
      // Answerable on the spot, so it isn't even queued.
      const outbound = blockOutbound();
      const acc = await db(USER).accounts.create({
        connectorId: "binance",
        label: "Binance",
        creds: JSON.stringify({ apiKey: "only half" }),
      });

      await run(USER, handleSyncAccount({ accountId: acc.id }));

      expect(outbound.calls).toEqual([]);
      expect(await tableKinds()).toEqual([]);
    });

    // -- queued into a round with its job, returns at once --

    const cex = (label: string) =>
      db(USER).accounts.create({
        connectorId: "binance",
        label,
        creds: JSON.stringify({ apiKey: "k", secret: "s" }),
      });

    const queued = async (accountId: string) => {
      const out: SyncAccountStart = await run(USER, handleSyncAccount({ accountId }));
      if (!out.queued) throw new Error(`expected a queued sync, got ${JSON.stringify(out)}`);
      return out;
    };

    it("account with full credentials -> opens a round holding only it, with one sync-round job; no upstream calls", async () => {
      const outbound = blockOutbound();
      await cex("Other account");
      const acc = await cex("Binance");

      const out = await queued(acc.id);

      expect(outbound.calls).toEqual([]);
      const def = await db(USER).portfolios.ensureDefault();
      expect(out.portfolioId).toBe(def.id);
      expect(out.round.state).toBe("running");
      expect(out.round.statuses).toEqual({ [acc.id]: "pending" });
      expect(await takeRoundJobs()).toEqual([
        { kind: "sync-round", userId: USER, portfolioId: def.id, roundId: out.roundId },
      ]);
      // Follow-ups come with the round's finish, not with its start.
      expect(await tableKinds()).toEqual([]);
      expect(queue.wakes.count).toBe(1);
    });

    it("running that job -> this account is recorded and the round finishes (the frontend waits on this cell)", async () => {
      const acc = await cex("Binance");
      const out = await queued(acc.id);

      const [job] = await takeRoundJobs();
      expect((await consumeJob(job)).outcome).toBe("done");

      const round = Option.getOrNull(await db(USER).syncRounds.get(out.portfolioId));
      expect(round?.roundId).toBe(out.roundId);
      expect(round?.accounts[acc.id]?.status).toBe("failed"); // outbound cut off
      expect(round?.finishedAt).not.toBeNull();
    });

    it("account in another portfolio -> queued into that portfolio's round", async () => {
      const watch = await db(USER).portfolios.create({ name: "Watchlist" });
      const acc = await cex("In watchlist");
      await db(USER).portfolios.assignAccount(acc.id, watch.id);

      const out = await queued(acc.id);

      expect(out.portfolioId).toBe(watch.id);
      expect((await takeRoundJobs())[0]?.portfolioId).toBe(watch.id);
    });

    // A round is already running for the same portfolio (another device clicked full sync, cron just opened one): don't overwrite it, pull this account in.
    it("hits a live round -> pulled into that round (accounts outside the list are added), no second round opened", async () => {
      await cex("Already in round");
      const full = await run(USER, startSyncRound({ auto: false }));
      if (!full.round) throw new Error("no round");
      const late = await cex("Added after round opened");
      await clearJobs();

      const out = await queued(late.id);

      expect(out.roundId).toBe(full.round.roundId);
      expect(Object.keys(out.round.statuses)).toHaveLength(2);
      expect(out.round.statuses[late.id]).toBe("pending");
      expect((await takeRoundJobs()).map((j) => j.roundId)).toEqual([full.round.roundId]);
    });

    // A double click (or a manual hit colliding with cron's) -> two jobs for one round, but the account syncs only once.
    it("same account queued twice -> the first job syncs and records, the second is a no-op (no outbound, no rewrite)", async () => {
      const BTC_ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
      const acc = await db(USER).accounts.create({
        connectorId: "bitcoin",
        label: "cold",
        creds: JSON.stringify({ addressOrXpub: BTC_ADDRESS }),
      });
      const first = await queued(acc.id);
      const second = await queued(acc.id);
      expect(second.roundId).toBe(first.roundId);
      const [a, b] = await takeRoundJobs();
      expect(b).toEqual(a);

      const outbound = stubOutbound([
        [
          "/api/v2/address/",
          () => json({ address: BTC_ADDRESS, balance: "150000000", unconfirmedBalance: "0" }),
        ],
      ]);
      await consumeJob(a);
      const afterFirst = outbound.calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      await consumeJob(b);
      expect(outbound.calls.length).toBe(afterFirst);

      const round = Option.getOrNull(await db(USER).syncRounds.get(first.portfolioId));
      expect(round?.accounts[acc.id]?.status).toBe("synced");
      const latest = await db(USER).snapshots.latest();
      expect(latest.map((s) => s.snapshot.accountId)).toEqual([acc.id]);
    });

    it("empty accountId -> rejected by schema", () => {
      expect(SyncAccountInput.safeParse({ accountId: "" }).success).toBe(false);
    });
  });
});
