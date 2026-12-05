import {
  Database,
  type DbRequest,
  type OpenSyncRoundResult,
  type SyncRoundEntry,
  type SyncRoundRecord,
  type SyncRoundTrigger,
} from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Cause, Effect, Option } from "effect";
import { SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { enqueue, wakeWorker } from "@/lib/server/jobs/queue";
import { hourlyUserJobs } from "@/lib/server/jobs/user-jobs";
import { scopedMembership } from "@/lib/server/portfolio/scope";
import { forUser, jobBodiesForUser, type UserJobs } from "@/lib/server/runtime";
import { roundJobOf } from "./round-job";
import { everyRoster, isPending, ROUND_RETENTION_MS, rosterFor, skipFresh } from "./round-policy";

// Starting rounds: opening one (or joining the live one) and queueing the job that runs it, in one
// transaction, so a round never exists without its job. No upstream calls here.

/** `none`: the live round already holds everything asked for, so nothing was queued. */
type Claim =
  | { kind: "opened" | "joined"; round: SyncRoundRecord; queued: number }
  | { kind: "none"; round: SyncRoundRecord | null };

/**
 * Opens a round over `roster`, or adds `toJoin(live)` to the live one. Either write carries the
 * round's job when it leaves something pending. A failed enlist means the live round just ended, so
 * the open is tried once more.
 */
const claimPortfolio = (input: {
  portfolioId: string;
  roster: readonly SyncRoundEntry[];
  trigger: SyncRoundTrigger;
  toJoin: (live: SyncRoundRecord) => readonly SyncRoundEntry[];
}): Effect.Effect<Claim, never, Database | DbRequest | UserJobs> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const { portfolioId } = input;
    const jobsFor = (roundId: string, entries: readonly SyncRoundEntry[]) =>
      entries.some(isPending)
        ? jobBodiesForUser((userId) => [roundJobOf(userId, { portfolioId, roundId })])
        : Effect.succeed([]);
    let live: SyncRoundRecord | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const roundId = crypto.randomUUID();
      const out = yield* db.syncRounds.open({
        portfolioId,
        roundId,
        trigger: input.trigger,
        accounts: input.roster,
        ttlMs: SYNC_ROUND_TTL_MS,
        retentionMs: ROUND_RETENTION_MS,
        jobs: yield* jobsFor(roundId, input.roster),
      });
      if (out.opened)
        return { kind: "opened" as const, round: out.round, queued: queued(input.roster) };
      if (out.round == null) return { kind: "none" as const, round: null };
      live = out.round;
      const joining = input.toJoin(live);
      if (joining.length === 0) return { kind: "none" as const, round: live };
      const joined = yield* db.syncRounds.enlist({
        portfolioId,
        roundId: live.roundId,
        accounts: joining,
        ttlMs: SYNC_ROUND_TTL_MS,
        jobs: yield* jobsFor(live.roundId, joining),
      });
      if (Option.isSome(joined))
        return { kind: "joined" as const, round: joined.value, queued: queued(joining) };
    }
    return { kind: "none" as const, round: live };
  }).pipe(
    Effect.tap((claim) => (claim.kind !== "none" && claim.queued > 0 ? wakeWorker : Effect.void)),
  );

const queued = (entries: readonly SyncRoundEntry[]): number => entries.filter(isPending).length;

const notInRound =
  (roster: readonly SyncRoundEntry[]) =>
  (live: SyncRoundRecord): SyncRoundEntry[] =>
    roster.filter((a) => live.accounts[a.id] === undefined);

/**
 * Manual / auto round. A live round is joined rather than overwritten: roster accounts missing from
 * it are added and only they run. Auto rounds enter fresh accounts as skipped; if that planning
 * fails they run everything. With nothing to run the round opens already finished.
 */
export const startSyncRound = (input: {
  portfolioId?: string;
  auto: boolean;
  /** An auto round skips only accounts synced this recently, not everything still fresh. */
  skipSyncedWithinMs?: number;
}): Effect.Effect<OpenSyncRoundResult, never, Database | DbRequest | UserJobs> =>
  Effect.gen(function* () {
    const { portfolioId, roster } = yield* rosterFor(input.portfolioId);
    const planned = input.auto
      ? yield* skipFresh(roster, input.skipSyncedWithinMs).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "skip-fresh planning failed; running full round",
              Cause.pretty(cause),
            ).pipe(Effect.as(roster)),
          ),
        )
      : roster;
    const claim = yield* claimPortfolio({
      portfolioId,
      roster: planned,
      trigger: "manual",
      toJoin: notInRound(planned),
    });
    return claim.kind === "opened"
      ? { opened: true as const, round: claim.round }
      : { opened: false as const, round: claim.round };
  });

/**
 * Single-account sync: a one-account round, or the account (re)entered into the live one, which
 * reruns it even if it already settled there.
 */
export const startAccountRound = (account: {
  id: string;
  label: string;
}): Effect.Effect<SyncRoundRecord, never, Database | DbRequest | UserJobs> =>
  Effect.gen(function* () {
    const portfolioId = (yield* scopedMembership(undefined)).portfolioIdOf(account.id);
    const claim = yield* claimPortfolio({
      portfolioId,
      roster: [account],
      trigger: "manual",
      toJoin: () => [account],
    });
    if (claim.kind === "none") return yield* Effect.die(new Error("could not start a sync round"));
    return claim.round;
  });

/** What one user's sweep queued: accounts entered into rounds, and jobs inserted or sent. */
export interface UserSweep {
  accounts: number;
  jobs: number;
}

/**
 * One round per portfolio, each account in exactly one. A user with no round left to run gets the
 * follow-up jobs now; otherwise each round's job queues them when it finishes.
 */
const sweepUser = (userId: string): Effect.Effect<UserSweep, Error> =>
  Effect.gen(function* () {
    let accounts = 0;
    let rounds = 0;
    for (const { portfolioId, roster } of yield* everyRoster()) {
      const claim = yield* claimPortfolio({
        portfolioId,
        roster,
        trigger: "cron",
        toJoin: notInRound(roster),
      });
      if (claim.kind === "none" || claim.queued === 0) continue;
      accounts += claim.queued;
      rounds += 1;
    }
    if (rounds > 0) return { accounts, jobs: rounds };
    const followUps = hourlyUserJobs(userId);
    yield* enqueue(followUps);
    return { accounts, jobs: followUps.length };
  }).pipe((work) => forUser(userId, work));

export interface FanOutResult {
  users: number;
  accounts: number;
  failed: number;
  jobs: number;
}

/**
 * The hourly sweep, serial per user. Each user is isolated at the Cause level (failures are
 * defects), so one bad user can't block the rest; logs omit userId. `sweepOne` is injectable for tests.
 */
export const fanOutAllUsers = (
  userIds: readonly string[],
  sweepOne: (userId: string) => Effect.Effect<UserSweep, Error> = sweepUser,
): Effect.Effect<FanOutResult> =>
  Effect.forEach(userIds, (userId) =>
    sweepOne(userId).pipe(
      Effect.map((swept) => ({ ...swept, failed: 0 })),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          getLogger(["folio", "schedules"]).warn("user sweep failed, user skipped", {
            error: Cause.pretty(cause),
          });
          return { accounts: 0, failed: 1, jobs: 0 };
        }),
      ),
    ),
  ).pipe(
    Effect.map((per) => ({
      users: userIds.length,
      accounts: per.reduce((n, p) => n + p.accounts, 0),
      failed: per.reduce((n, p) => n + p.failed, 0),
      jobs: per.reduce((n, p) => n + p.jobs, 0),
    })),
  );
