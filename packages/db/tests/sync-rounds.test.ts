import { sql } from "drizzle-orm";
import { Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import type { SyncFailure, SyncRoundRecord } from "../src/domains/sync-rounds";
import { jobs, scheduleTicks, userCache } from "../src/schema";
import { db, forDomain, forGlobal, NOW, resetUser } from "./harness";

// Runs against a real database: correctness lives in SQL (conditional upsert `WHERE`, JSON edits in place, a mismatched round id falling through).

const rounds = forDomain((db) => db.syncRounds);

const USER_A = "user-a";
const USER_B = "user-b";
const PF = "pf-1";
const TTL = 120_000;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const GAVE_UP: SyncFailure = { tier: "internal" };

/** Writes a raw value straight onto the key; a "bad value blocks opening a round" case can only be built by bypassing the store. */
async function seedRawValue(userId: string, v: string, expiresAt: number): Promise<void> {
  await db
    .insert(userCache)
    .values({ userId, k: `sync-round:${PF}`, v, expiresAt })
    .onConflictDoUpdate({ target: [userCache.userId, userCache.k], set: { v, expiresAt } });
}

beforeEach(async () => {
  await db.delete(jobs);
  await resetUser(USER_A);
  await resetUser(USER_B);
});

const ACCOUNTS = [
  { id: "acc-1", label: "Binance spot" },
  { id: "acc-2", label: "Kraken" },
];

// Non-null on the assertion side: these cases can't build a row deleted between two statements, so open's null branch is unreachable here.
const open = async (
  userId: string,
  roundId: string,
  nowMs = NOW,
  over: { portfolioId?: string; trigger?: "manual" | "cron"; jobs?: string[] } = {},
) => {
  const out = await rounds(userId, nowMs).open({
    portfolioId: over.portfolioId ?? PF,
    roundId,
    trigger: over.trigger ?? "manual",
    accounts: ACCOUNTS,
    ttlMs: TTL,
    retentionMs: RETENTION,
    jobs: over.jobs ?? [],
  });
  if (out.round == null) throw new Error("open returned no round — the row vanished mid-test?");
  return { opened: out.opened, round: out.round };
};

/** Ends a round regardless of what is pending (the give-up path), so cases can stage a finished round. */
const finish = (userId: string, at: number, roundId = "r1") =>
  rounds(userId, at).abandon({
    portfolioId: PF,
    roundId,
    failure: GAVE_UP,
    retentionMs: RETENTION,
    jobs: [],
  });

const queued = async () =>
  await db.select({ body: jobs.body, runAt: jobs.runAt }).from(jobs).orderBy(jobs.id);

const read = async (userId: string, nowMs = NOW, portfolioId = PF): Promise<SyncRoundRecord> => {
  const got = await rounds(userId, nowMs).get(portfolioId);
  if (Option.isNone(got)) throw new Error("expected a round");
  return got.value;
};

describe("open round", () => {
  it("writes the round header and per-account detail; heartbeat expiry = now + ttl", async () => {
    const { round, opened } = await open(USER_A, "r1");
    expect(opened).toBe(true);
    expect(round.roundId).toBe("r1");
    expect(round.trigger).toBe("manual");
    expect(round.startedAt).toBe(NOW);
    expect(round.finishedAt).toBeNull();
    expect(round.expiresAt).toBe(NOW + TTL);
    expect(round.accounts).toEqual({
      "acc-1": { label: "Binance spot", status: "pending" },
      "acc-2": { label: "Kraken", status: "pending" },
    });
    expect(await read(USER_A)).toEqual(round);
  });

  // Idempotent: a second device (or cron racing a manual run) sees the same round, not a fresh one that wipes the detail.
  it("a live round returns the same round without overwriting", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 1).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "synced",
      ttlMs: TTL,
    });

    const { round, opened } = await open(USER_A, "r2", NOW + 2);
    expect(opened).toBe(false);
    expect(round.roundId).toBe("r1");
    expect(round.accounts["acc-1"]?.status).toBe("synced");
  });

  it("a finished previous round is replaced by a new one", async () => {
    await open(USER_A, "r1");
    await finish(USER_A, NOW + 1);

    const { round, opened } = await open(USER_A, "r2", NOW + 2);
    expect(opened).toBe(true);
    expect(round.roundId).toBe("r2");
    expect(round.accounts["acc-1"]?.status).toBe("pending");
  });

  // Unfinished with a dead heartbeat means the worker died; otherwise that portfolio could never open a round again.
  it("an unfinished but expired previous round is replaced", async () => {
    await open(USER_A, "r1");
    const { round, opened } = await open(USER_A, "r2", NOW + TTL + 1);
    expect(opened).toBe(true);
    expect(round.roundId).toBe("r2");
    expect(round.expiresAt).toBe(NOW + TTL + 1 + TTL);
  });

  // `expiresAt` means "alive until this instant": now == expiresAt counts as expired (same `<=` as cache staleness). Asserts exact values, not wall clock.
  it("the exact expiry instant counts as expired", async () => {
    await open(USER_A, "r1");
    const { opened } = await open(USER_A, "r2", NOW + TTL);
    expect(opened).toBe(true);
  });

  it("one key per portfolio; another portfolio's round is independent", async () => {
    await open(USER_A, "r1");
    const { round, opened } = await open(USER_A, "r2", NOW, { portfolioId: "pf-2" });
    expect(opened).toBe(true);
    expect(round.roundId).toBe("r2");
    expect((await read(USER_A)).roundId).toBe("r1");
  });

  it("isolated per user: B opening a round leaves A's key alone", async () => {
    await open(USER_A, "r1");
    await open(USER_B, "r2");
    expect((await read(USER_A)).roundId).toBe("r1");
    expect((await read(USER_B)).roundId).toBe("r2");
  });
});

describe("open round with its jobs (one transaction)", () => {
  it("opening inserts its jobs, due now", async () => {
    await open(USER_A, "r1", NOW, { jobs: ["run r1"] });
    expect(await queued()).toEqual([{ body: "run r1", runAt: NOW }]);
  });

  it("losing to a live round inserts nothing", async () => {
    await open(USER_A, "r1", NOW, { jobs: ["run r1"] });
    const { opened } = await open(USER_A, "r2", NOW + 1, { jobs: ["run r2"] });
    expect(opened).toBe(false);
    expect((await queued()).map((j) => j.body)).toEqual(["run r1"]);
  });

  // The outbox guarantee: a round never exists without the job that runs it.
  it("a failing job insert rolls the round back", async () => {
    await db.execute(
      sql.raw(
        "CREATE FUNCTION refuse_job() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'jobs down'; END $$ LANGUAGE plpgsql",
      ),
    );
    await db.execute(
      sql.raw(
        "CREATE TRIGGER refuse_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION refuse_job()",
      ),
    );
    try {
      await expect(open(USER_A, "r1", NOW, { jobs: ["run r1"] })).rejects.toThrow();
    } finally {
      await db.execute(sql.raw("DROP TRIGGER refuse_job ON jobs"));
      await db.execute(sql.raw("DROP FUNCTION refuse_job()"));
    }
    expect(Option.isNone(await rounds(USER_A).get(PF))).toBe(true);
  });

  it("nothing pending (every account skipped) -> opens already finished, kept for the retention", async () => {
    const out = await rounds(USER_A, NOW).open({
      portfolioId: PF,
      roundId: "r1",
      trigger: "manual",
      accounts: [{ id: "acc-1", label: "Fresh", status: "skipped" }],
      ttlMs: TTL,
      retentionMs: RETENTION,
      jobs: [],
    });
    expect(out.opened).toBe(true);
    expect(out.round?.finishedAt).toBe(NOW);
    expect(out.round?.expiresAt).toBe(NOW + RETENTION);
    expect(out.round?.accounts).toEqual({ "acc-1": { label: "Fresh", status: "skipped" } });
  });

  it("an empty roster also opens finished", async () => {
    const out = await rounds(USER_A, NOW).open({
      portfolioId: PF,
      roundId: "r1",
      trigger: "cron",
      accounts: [],
      ttlMs: TTL,
      retentionMs: RETENTION,
      jobs: [],
    });
    expect(out.round?.finishedAt).toBe(NOW);
  });
});

describe("read round", () => {
  it("none when never opened", async () => {
    expect(Option.isNone(await rounds(USER_A).get(PF))).toBe(true);
  });

  it("bad JSON on the key reads as none, and the next open overwrites it", async () => {
    await seedRawValue(USER_A, "not-json{{{", NOW + TTL);
    expect(Option.isNone(await rounds(USER_A).get(PF))).toBe(true);

    // A bad value (unfinished, unexpired) would otherwise block this portfolio's sync forever, so open's setWhere must accept it.
    const { opened, round } = await open(USER_A, "r-recover");
    expect(opened).toBe(true);
    expect(round.roundId).toBe("r-recover");
  });

  it("valid JSON that is not a round (no roundId) is treated like a bad value", async () => {
    await seedRawValue(USER_A, JSON.stringify({ hello: "world" }), NOW + TTL);
    expect(Option.isNone(await rounds(USER_A).get(PF))).toBe(true);
    const { opened } = await open(USER_A, "r-recover");
    expect(opened).toBe(true);
  });
});

describe("per-account result", () => {
  it("stores the status and the failure's facts, and renews the heartbeat to now + ttl", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 5).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-2",
      status: "failed",
      failure: { tier: "auth", upstream: "Kraken", status: 401 },
      ttlMs: TTL,
    });

    const round = await read(USER_A);
    expect(round.accounts["acc-2"]).toEqual({
      label: "Kraken",
      status: "failed",
      failure: { tier: "auth", upstream: "Kraken", status: 401 },
    });
    expect(round.accounts["acc-1"]?.status).toBe("pending");
    expect(round.expiresAt).toBe(NOW + 5 + TTL);
  });

  it("needs-credentials is a result, not a failure", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 5).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "needs-keys",
      ttlMs: TTL,
    });
    expect((await read(USER_A)).accounts["acc-1"]?.status).toBe("needs-keys");
  });

  // Race: an old round's worker is still running while the key holds a new round; the round-id-conditioned statement no-ops instead of corrupting the new detail.
  it("a mismatched round id is a no-op", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 5).settle({
      portfolioId: PF,
      roundId: "STALE",
      accountId: "acc-1",
      status: "synced",
      ttlMs: TTL,
    });

    const round = await read(USER_A);
    expect(round.accounts["acc-1"]?.status).toBe("pending");
    // The stale worker must not renew the heartbeat either, or a dead round would look alive forever.
    expect(round.expiresAt).toBe(NOW + TTL);
  });

  it("an unknown accountId does not add a detail entry", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 5).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "ghost",
      status: "synced",
      ttlMs: TTL,
    });
    expect(Object.keys((await read(USER_A)).accounts).sort()).toEqual(["acc-1", "acc-2"]);
  });

  // Two messages for one account racing past the consumer's pending check (at-least-once redelivery): the first settle counts, the later one doesn't rewrite it.
  it("an already settled account: a second settle is a no-op and keeps status and text", async () => {
    await open(USER_A, "r1");
    const settle = (at: number, status: "synced" | "failed", failure?: SyncFailure) =>
      rounds(USER_A, at).settle({
        portfolioId: PF,
        roundId: "r1",
        accountId: "acc-1",
        status,
        failure,
        ttlMs: TTL,
      });
    await settle(NOW + 1, "synced");
    await settle(NOW + 2, "failed", { tier: "unavailable", upstream: "Binance" });
    const round = await read(USER_A);
    expect(round.accounts["acc-1"]).toEqual({ label: "Binance spot", status: "synced" });
    expect(round.expiresAt).toBe(NOW + 1 + TTL);
  });

  // Finishing writes the final report with a 7-day retention; a late settle that still matched would alter it and reset retention to 120s.
  it("a finished round: settle is a no-op, report and retention untouched", async () => {
    await open(USER_A, "r1");
    await finish(USER_A, NOW + 1);
    await rounds(USER_A, NOW + 2).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "failed",
      failure: { tier: "parse", upstream: "Binance" },
      ttlMs: TTL,
    });
    const round = await read(USER_A);
    expect(round.accounts["acc-1"]).toEqual({
      label: "Binance spot",
      status: "failed",
      failure: GAVE_UP,
    });
    expect(round.expiresAt).toBe(NOW + 1 + RETENTION);
  });
});

describe("resume (a job picks the round up)", () => {
  it("returns the round and renews the heartbeat to now + ttl", async () => {
    await open(USER_A, "r1");
    const got = await rounds(USER_A, NOW + 60_000).resume({
      portfolioId: PF,
      roundId: "r1",
      ttlMs: TTL,
    });
    expect(Option.getOrNull(got)?.expiresAt).toBe(NOW + 60_000 + TTL);
    expect((await read(USER_A)).expiresAt).toBe(NOW + 60_000 + TTL);
  });

  // A job that ran late still owns its round: it reads running again instead of staying interrupted.
  it("an expired but unfinished round resumes", async () => {
    await open(USER_A, "r1");
    const got = await rounds(USER_A, NOW + TTL + 5).resume({
      portfolioId: PF,
      roundId: "r1",
      ttlMs: TTL,
    });
    expect(Option.getOrNull(got)?.expiresAt).toBe(NOW + TTL + 5 + TTL);
  });

  it("a mismatched round id is none and writes nothing", async () => {
    await open(USER_A, "r1");
    const got = await rounds(USER_A, NOW + 60_000).resume({
      portfolioId: PF,
      roundId: "STALE",
      ttlMs: TTL,
    });
    expect(Option.isNone(got)).toBe(true);
    expect((await read(USER_A)).expiresAt).toBe(NOW + TTL);
  });

  // A job running after its round finished must not shorten the 7-day retention back to the TTL.
  it("a finished round is none and its retention is untouched", async () => {
    await open(USER_A, "r1");
    await finish(USER_A, NOW + 1);
    const got = await rounds(USER_A, NOW + 2).resume({
      portfolioId: PF,
      roundId: "r1",
      ttlMs: TTL,
    });
    expect(Option.isNone(got)).toBe(true);
    expect((await read(USER_A)).expiresAt).toBe(NOW + 1 + RETENTION);
  });
});

describe("abandon (give-up)", () => {
  it("records every pending account failed with the given failure, keeps settled ones, finishes with retention", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 1).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "synced",
      ttlMs: TTL,
    });
    const got = await rounds(USER_A, NOW + 9).abandon({
      portfolioId: PF,
      roundId: "r1",
      failure: GAVE_UP,
      retentionMs: RETENTION,
      jobs: ['{"kind":"prices"}'],
    });

    expect(Option.getOrNull(got)?.finishedAt).toBe(NOW + 9);
    const round = await read(USER_A);
    expect(round.accounts).toEqual({
      "acc-1": { label: "Binance spot", status: "synced" },
      "acc-2": { label: "Kraken", status: "failed", failure: GAVE_UP },
    });
    expect(round.expiresAt).toBe(NOW + 9 + RETENTION);
    expect(await queued()).toEqual([{ body: '{"kind":"prices"}', runAt: NOW + 9 }]);
  });

  it("a mismatched or finished round is none, nothing written, no job inserted", async () => {
    await open(USER_A, "r1");
    const stale = await rounds(USER_A, NOW + 9).abandon({
      portfolioId: PF,
      roundId: "STALE",
      failure: GAVE_UP,
      retentionMs: RETENTION,
      jobs: ["follow-up"],
    });
    expect(Option.isNone(stale)).toBe(true);
    expect((await read(USER_A)).finishedAt).toBeNull();
    await finish(USER_A, NOW + 10);
    const again = await rounds(USER_A, NOW + 11).abandon({
      portfolioId: PF,
      roundId: "r1",
      failure: GAVE_UP,
      retentionMs: RETENTION,
      jobs: ["follow-up"],
    });
    expect(Option.isNone(again)).toBe(true);
    expect((await read(USER_A)).finishedAt).toBe(NOW + 10);
    expect(await queued()).toEqual([]);
  });
});

// The round's job finishes the round once nothing is pending, inserting the follow-up jobs with it.
describe("finish when settled (finishIfSettled)", () => {
  const settle = (accountId: string, at: number) =>
    rounds(USER_A, at).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId,
      status: "synced",
      ttlMs: TTL,
    });
  const finishIfSettled = (at: number, roundId = "r1", followUps: string[] = []) =>
    rounds(USER_A, at).finishIfSettled({
      portfolioId: PF,
      roundId,
      retentionMs: RETENTION,
      jobs: followUps,
    });

  it("does not finish, nor insert its follow-up jobs, while any account is pending", async () => {
    await open(USER_A, "r1");
    await settle("acc-1", NOW + 1);
    expect(Option.isNone(await finishIfSettled(NOW + 2, "r1", ["follow-up"]))).toBe(true);
    expect((await read(USER_A)).finishedAt).toBeNull();
    expect(await queued()).toEqual([]);
  });

  it("the last settler finishes the round, extends retention, inserts its follow-ups due now", async () => {
    await open(USER_A, "r1");
    await settle("acc-1", NOW + 1);
    await settle("acc-2", NOW + 2);
    const got = await finishIfSettled(NOW + 3, "r1", ["a", "b"]);
    expect(await queued()).toEqual([
      { body: "a", runAt: NOW + 3 },
      { body: "b", runAt: NOW + 3 },
    ]);
    expect(Option.getOrNull(got)?.finishedAt).toBe(NOW + 3);
    const round = await read(USER_A);
    expect(round.finishedAt).toBe(NOW + 3);
    expect(round.expiresAt).toBe(NOW + 3 + RETENTION);
  });

  // Two consumers each call it after settling: only one wins, and the finish time isn't rewritten.
  it("already finished: a second call is a no-op", async () => {
    await open(USER_A, "r1");
    await settle("acc-1", NOW + 1);
    await settle("acc-2", NOW + 2);
    await finishIfSettled(NOW + 3, "r1", ["once"]);
    expect(Option.isNone(await finishIfSettled(NOW + 4, "r1", ["twice"]))).toBe(true);
    expect((await read(USER_A)).finishedAt).toBe(NOW + 3);
    expect((await queued()).map((j) => j.body)).toEqual(["once"]);
  });

  it("a mismatched round id is a no-op", async () => {
    await open(USER_A, "r1");
    await settle("acc-1", NOW + 1);
    await settle("acc-2", NOW + 2);
    expect(Option.isNone(await finishIfSettled(NOW + 3, "STALE"))).toBe(true);
    expect((await read(USER_A)).finishedAt).toBeNull();
  });
});

describe("enlist into a live round (enlist)", () => {
  const enlist = (at: number, id: string, roundId = "r1", followUps: string[] = []) =>
    rounds(USER_A, at).enlist({
      portfolioId: PF,
      roundId,
      accounts: [{ id, label: `label ${id}` }],
      ttlMs: TTL,
      jobs: followUps,
    });

  it("an account not on the list is added as pending and renews the heartbeat; finishIfSettled waits for it", async () => {
    await open(USER_A, "r1");
    const got = await enlist(NOW + 5, "acc-3");
    expect(Option.getOrNull(got)?.accounts["acc-3"]).toEqual({
      label: "label acc-3",
      status: "pending",
    });
    const round = await read(USER_A);
    expect(round.expiresAt).toBe(NOW + 5 + TTL);
    for (const id of ["acc-1", "acc-2"]) {
      await rounds(USER_A, NOW + 6).settle({
        portfolioId: PF,
        roundId: "r1",
        accountId: id,
        status: "synced",
        ttlMs: TTL,
      });
    }
    const fin = await rounds(USER_A, NOW + 7).finishIfSettled({
      portfolioId: PF,
      roundId: "r1",
      retentionMs: RETENTION,
      jobs: [],
    });
    expect(Option.isNone(fin)).toBe(true);
  });

  it("an already settled account goes back to pending (sync again)", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 1).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "failed",
      failure: GAVE_UP,
      ttlMs: TTL,
    });
    await enlist(NOW + 2, "acc-1");
    expect((await read(USER_A)).accounts["acc-1"]).toEqual({
      label: "label acc-1",
      status: "pending",
    });
  });

  it("finished / expired / mismatched round id: no-op, nothing written, no job inserted", async () => {
    await open(USER_A, "r1");
    expect(Option.isNone(await enlist(NOW + 1, "acc-3", "STALE", ["job"]))).toBe(true);
    expect(Option.isNone(await enlist(NOW + TTL, "acc-3", "r1", ["job"]))).toBe(true);
    await finish(USER_A, NOW + 2);
    expect(Option.isNone(await enlist(NOW + 3, "acc-3", "r1", ["job"]))).toBe(true);
    expect((await read(USER_A)).accounts["acc-3"]).toBeUndefined();
    expect(await queued()).toEqual([]);
  });

  it("several accounts at once, one already there reset in place, a skipped one kept skipped; its job inserted", async () => {
    await open(USER_A, "r1");
    await rounds(USER_A, NOW + 1).settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "acc-1",
      status: "synced",
      ttlMs: TTL,
    });
    const got = await rounds(USER_A, NOW + 2).enlist({
      portfolioId: PF,
      roundId: "r1",
      accounts: [
        { id: "acc-4", label: "four" },
        { id: "acc-1", label: "one again" },
        { id: "acc-3", label: "fresh", status: "skipped" },
      ],
      ttlMs: TTL,
      jobs: ["run-round"],
    });
    expect(Object.entries(Option.getOrThrow(got).accounts)).toEqual([
      ["acc-1", { label: "one again", status: "pending" }],
      ["acc-2", { label: "Kraken", status: "pending" }],
      ["acc-4", { label: "four", status: "pending" }],
      ["acc-3", { label: "fresh", status: "skipped" }],
    ]);
    expect(await queued()).toEqual([{ body: "run-round", runAt: NOW + 2 }]);
  });
});

// The app walks `round.accounts` in key order (first pending label, failure list), so in-place edits must keep the order the round was opened with; values with quotes, backslashes and non-ASCII text must survive being rewritten in SQL.
describe("edits keep the document intact", () => {
  const ROSTER = [
    { id: "zz-last-by-name", label: 'Kraken "pro" \\ 交易所' },
    { id: "b", label: "Binance" },
    { id: "aaa-first-by-name", label: "Wallet 🚀" },
  ];

  it("settle, enlist and abandon leave accounts in roster order with new ones appended, labels untouched", async () => {
    const r = rounds(USER_A);
    await r.open({
      portfolioId: PF,
      roundId: "r1",
      trigger: "cron",
      accounts: ROSTER,
      ttlMs: TTL,
      retentionMs: RETENTION,
      jobs: [],
    });
    await r.settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "b",
      status: "failed",
      failure: { tier: "rate-limited", upstream: 'said "slow \\ down"', status: 429 },
      ttlMs: TTL,
    });
    await r.enlist({
      portfolioId: PF,
      roundId: "r1",
      accounts: [{ id: "m-new", label: "New 'one'" }],
      ttlMs: TTL,
      jobs: [],
    });
    await r.settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: "zz-last-by-name",
      status: "synced",
      ttlMs: TTL,
    });
    await r.abandon({
      portfolioId: PF,
      roundId: "r1",
      failure: GAVE_UP,
      retentionMs: RETENTION,
      jobs: [],
    });

    const round = await read(USER_A);
    expect(Object.keys(round.accounts)).toEqual([
      "zz-last-by-name",
      "b",
      "aaa-first-by-name",
      "m-new",
    ]);
    expect(round).toEqual({
      roundId: "r1",
      portfolioId: PF,
      trigger: "cron",
      startedAt: NOW,
      finishedAt: NOW,
      accounts: {
        "zz-last-by-name": { label: ROSTER[0].label, status: "synced" },
        b: {
          label: "Binance",
          status: "failed",
          failure: { tier: "rate-limited", upstream: 'said "slow \\ down"', status: 429 },
        },
        "aaa-first-by-name": {
          label: "Wallet 🚀",
          status: "failed",
          failure: GAVE_UP,
        },
        "m-new": { label: "New 'one'", status: "failed", failure: GAVE_UP },
      },
      expiresAt: NOW + RETENTION,
    });
  });

  it("an account id is a value, not a path: dots, quotes and brackets address exactly that key", async () => {
    const odd = [
      { id: 'a.b"c[0]', label: "odd" },
      { id: "a", label: "plain" },
    ];
    const r = rounds(USER_A);
    await r.open({
      portfolioId: PF,
      roundId: "r1",
      trigger: "manual",
      accounts: odd,
      ttlMs: TTL,
      retentionMs: RETENTION,
      jobs: [],
    });
    await r.settle({
      portfolioId: PF,
      roundId: "r1",
      accountId: 'a.b"c[0]',
      status: "synced",
      ttlMs: TTL,
    });
    expect((await read(USER_A)).accounts).toEqual({
      'a.b"c[0]': { label: "odd", status: "synced" },
      a: { label: "plain", status: "pending" },
    });
  });
});

describe("job ledger", () => {
  // The job ledger's claim is what makes a job run once: these run the real statements, including two claimers at once.

  const store = forGlobal((g) => g.jobs)();
  const schedules = forGlobal((g) => g.schedules)();

  const LEASE = 90_000;

  beforeEach(async () => {
    await db.delete(jobs);
    await db.delete(scheduleTicks);
  });

  describe("job store", () => {
    it("claims the earliest due job, counts the attempt and pushes it out by the lease", async () => {
      await store.add([
        { body: "late", runAt: 2_000 },
        { body: "early", runAt: 1_000 },
        { body: "future", runAt: 9_000 },
      ]);

      const first = await store.claimNext(5_000, LEASE);
      expect(first).toMatchObject({ body: "early", attempts: 1 });
      const second = await store.claimNext(5_000, LEASE);
      expect(second).toMatchObject({ body: "late", attempts: 1 });
      // Both leases hold and the third is not due yet.
      expect(await store.claimNext(5_000, LEASE)).toBeNull();
      expect(await store.nextRunAt()).toBe(9_000);
    });

    it("same due time: the lower id goes first", async () => {
      await store.add([
        { body: "a", runAt: 1_000 },
        { body: "b", runAt: 1_000 },
      ]);
      expect((await store.claimNext(1_000, LEASE))?.body).toBe("a");
      expect((await store.claimNext(1_000, LEASE))?.body).toBe("b");
    });

    it("a claim whose lease ran out is claimed again with the next attempt number", async () => {
      await store.add([{ body: "x", runAt: 0 }]);
      expect((await store.claimNext(0, LEASE))?.attempts).toBe(1);
      expect(await store.claimNext(LEASE - 1, LEASE)).toBeNull();
      expect((await store.claimNext(LEASE, LEASE))?.attempts).toBe(2);
    });

    it("extendLease keeps a claimed job out of reach until the new time, attempts untouched", async () => {
      await store.add([{ body: "long", runAt: 0 }]);
      const long = await store.claimNext(0, LEASE);
      await store.extendLease(long!.id, 5 * LEASE);

      expect(await store.claimNext(5 * LEASE - 1, LEASE)).toBeNull();
      expect(await store.nextRunAt()).toBe(5 * LEASE);
      expect(await store.claimNext(5 * LEASE, LEASE)).toMatchObject({ id: long!.id, attempts: 2 });
    });

    it("two claimers at once never get the same job", async () => {
      await store.add(Array.from({ length: 8 }, (_, i) => ({ body: `j${i}`, runAt: 0 })));
      const claimed = await Promise.all(
        Array.from({ length: 8 }, () => store.claimNext(1_000, LEASE)),
      );
      const bodies = claimed.map((job) => job?.body).filter((body) => body !== undefined);
      expect(new Set(bodies).size).toBe(bodies.length);
      // Whatever a concurrent claimer skipped is still there for the next pass, never lost.
      const rest: string[] = [];
      for (let job = await store.claimNext(1_000, LEASE); job; ) {
        rest.push(job.body);
        job = await store.claimNext(1_000, LEASE);
      }
      expect([...bodies, ...rest].sort()).toEqual(Array.from({ length: 8 }, (_, i) => `j${i}`));
    });

    it("done deletes; retryAt reschedules with the error; bury keeps the row but out of reach", async () => {
      await store.add([
        { body: "ok", runAt: 0 },
        { body: "again", runAt: 0 },
        { body: "dead", runAt: 0 },
      ]);
      const ok = await store.claimNext(0, LEASE);
      const again = await store.claimNext(0, LEASE);
      const dead = await store.claimNext(0, LEASE);
      await store.done(ok!.id);
      await store.retryAt(again!.id, 500, "x".repeat(600));
      await store.bury(dead!.id, 700, "gave up");

      expect(await store.counts()).toEqual({ pending: 1, dead: 1 });
      expect(await store.nextRunAt()).toBe(500);
      const retried = await store.claimNext(500, LEASE);
      expect(retried).toMatchObject({ id: again!.id, attempts: 2 });
      expect(await store.claimNext(10 * LEASE, LEASE)).toMatchObject({ id: again!.id });
      const rows = await db.select().from(jobs);
      expect(rows.find((r) => r.id === again!.id)?.lastError).toHaveLength(500);
      expect(rows.find((r) => r.id === dead!.id)).toMatchObject({
        deadAt: 700,
        lastError: "gave up",
      });
    });

    it("release hands the job back due now, without the attempt it never ran", async () => {
      await store.add([{ body: "x", runAt: 0 }]);
      const claimed = await store.claimNext(0, LEASE);
      await store.release(claimed!.id, 10);
      expect(await store.claimNext(10, LEASE)).toMatchObject({ id: claimed!.id, attempts: 1 });
    });

    it("pruneDead removes only dead jobs older than the cut-off", async () => {
      await store.add([
        { body: "old", runAt: 0 },
        { body: "recent", runAt: 0 },
        { body: "pending", runAt: 0 },
      ]);
      const old = await store.claimNext(0, LEASE);
      const recent = await store.claimNext(0, LEASE);
      await store.bury(old!.id, 100, "e");
      await store.bury(recent!.id, 900, "e");
      await store.pruneDead(500);
      expect(await store.counts()).toEqual({ pending: 1, dead: 1 });
    });

    it("an empty ledger: nothing to claim, no next run, zero counts", async () => {
      await store.add([]);
      expect(await store.claimNext(1, LEASE)).toBeNull();
      expect(await store.nextRunAt()).toBeNull();
      expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
    });
  });

  describe("schedule ticks", () => {
    it("advance records a tick once and never moves backwards", async () => {
      expect(await schedules.lastTick("sweep")).toBeNull();
      expect(await schedules.advance("sweep", 1_000)).toBe(true);
      expect(await schedules.advance("sweep", 1_000)).toBe(false);
      expect(await schedules.advance("sweep", 500)).toBe(false);
      expect(await schedules.lastTick("sweep")).toBe(1_000);
      expect(await schedules.advance("sweep", 2_000)).toBe(true);
      // Schedules are independent.
      expect(await schedules.lastTick("daily")).toBeNull();
    });
  });
});
