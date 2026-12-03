import { Database, type DbRequest, type SyncRoundRecord } from "@folio/db";
import type { OracleServices } from "@folio/oracle";
import { type AccountSyncResult, Sweep, type SyncDepError } from "@folio/sync";
import { getLogger } from "@logtape/logtape";
import { Clock, Effect, Option, Schema, Stream } from "effect";
import { SYNC_ROUND_TIMEOUT_MS, SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { defineJob } from "@/lib/server/jobs/define";
import { bodyOf, type Enqueued, enqueue, jobOf, wakeWorker } from "@/lib/server/jobs/queue";
import { hourlyUserJobs } from "@/lib/server/jobs/user-jobs";
import { forUser } from "@/lib/server/runtime";
import { makeSyncServicesLayer } from "./deps";
import {
  issueOf,
  outcomeOf,
  ROUND_RETENTION_MS,
  SYNC_ROUND_ACCOUNTS_PER_RUN,
} from "./round-policy";
import { GENERIC_FAILURE, syncRoundView } from "./status";

// The job that runs a round: it syncs the round's pending accounts through `@folio/sync`, settling
// each one as it finishes. Per-account failures settle in the round; the job itself fails (and is
// retried) only when the database or the account listing does, and a retry picks up only what is
// still pending.

const log = getLogger(["folio", "jobs"]);

const SyncRoundPayload = {
  userId: Schema.NonEmptyString,
  /** Round key (`sync-round:<portfolioId>`). */
  portfolioId: Schema.NonEmptyString,
  /** If the key now holds another round, this job is stale and does nothing. */
  roundId: Schema.NonEmptyString,
};
type RoundRef = Schema.Struct.Type<typeof SyncRoundPayload>;

type Slot = Pick<SyncRoundRecord, "portfolioId" | "roundId">;

export const roundJobOf = (userId: string, round: Slot): Enqueued =>
  jobOf(syncRoundJob, { userId, portfolioId: round.portfolioId, roundId: round.roundId });

const settle = (
  job: RoundRef,
  accountId: string,
  outcome: ReturnType<typeof outcomeOf> | { status: "skipped" },
): Effect.Effect<void, never, Database | DbRequest> =>
  Effect.flatMap(Database, (db) =>
    db.syncRounds.settle({
      portfolioId: job.portfolioId,
      roundId: job.roundId,
      accountId,
      ...outcome,
      ttlMs: SYNC_ROUND_TTL_MS,
    }),
  );

/**
 * Syncs the scope's accounts and records what each kept of its outcome. The round's report
 * expires; the account keeps what went wrong until a clean sync. With `followUp`, a rate limit
 * that said how long to wait queues one more attempt for after the wait, with the issue.
 */
const syncAndRecord = (
  userId: string,
  scope: Parameters<typeof makeSyncServicesLayer>[0],
  followUp: boolean,
  then: (result: AccountSyncResult) => Effect.Effect<void, never, Database | DbRequest>,
): Effect.Effect<void, SyncDepError, Database | DbRequest | OracleServices> =>
  Sweep.syncUserStream(userId).pipe(
    Stream.runForEach((result) =>
      Effect.gen(function* () {
        const issue = issueOf(result, yield* Clock.currentTimeMillis, { followUp });
        if (issue !== undefined) {
          const retryAt = issue?.retryAt;
          const jobs =
            retryAt === undefined
              ? []
              : [
                  {
                    body: bodyOf(
                      jobOf(syncFollowUpJob, { userId, accountId: result.accountId, retryAt }),
                    ),
                    runAt: retryAt,
                  },
                ];
          yield* (yield* Database).accounts.recordSyncIssue(result.accountId, issue, jobs);
        }
        yield* then(result);
      }),
    ),
    Effect.provide(makeSyncServicesLayer(scope)),
  );

/** Syncs `ids` with bounded concurrency; an id no longer listed (archived or deleted) settles skipped. */
const syncAccounts = (job: RoundRef, ids: readonly string[]) =>
  Effect.gen(function* () {
    const reported = new Set<string>();
    yield* syncAndRecord(job.userId, { only: new Set(ids) }, true, (result) => {
      reported.add(result.accountId);
      return settle(job, result.accountId, outcomeOf(result));
    });
    yield* Effect.forEach(
      ids.filter((id) => !reported.has(id)),
      (id) => settle(job, id, { status: "skipped" }),
      { discard: true },
    );
  });

/**
 * Finishes the round once nothing is pending, inserting the user's follow-up jobs in the same
 * transaction. None when another run finished it, or an enlist added accounts (its own job runs them).
 */
const finishRound = (job: RoundRef) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const finished = yield* db.syncRounds.finishIfSettled({
      portfolioId: job.portfolioId,
      roundId: job.roundId,
      retentionMs: ROUND_RETENTION_MS,
      jobs: hourlyUserJobs(job.userId).map(bodyOf),
    });
    if (Option.isNone(finished)) return;
    yield* wakeWorker;
    const view = syncRoundView(finished.value, yield* Clock.currentTimeMillis);
    log.info("sync round done", {
      portfolioId: job.portfolioId,
      trigger: finished.value.trigger,
      total: view.total,
      synced: view.synced,
      failed: view.failed.length,
      needsKeys: view.needsKeys,
      skipped: view.skipped,
      unresolved: view.unresolved,
    });
  });

/**
 * One run takes at most `SYNC_ROUND_ACCOUNTS_PER_RUN` pending accounts, so it fits its timeout; the
 * rest go to a fresh run of the same job, queued before this one reports done.
 */
const runRound = (job: RoundRef): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const round = yield* db.syncRounds.resume({
      portfolioId: job.portfolioId,
      roundId: job.roundId,
      ttlMs: SYNC_ROUND_TTL_MS,
    });
    if (Option.isNone(round)) {
      log.info("stale sync round job skipped", { portfolioId: job.portfolioId });
      return;
    }
    const pending = Object.entries(round.value.accounts)
      .filter(([, a]) => a.status === "pending")
      .map(([id]) => id);
    const batch = pending.slice(0, SYNC_ROUND_ACCOUNTS_PER_RUN);
    if (batch.length > 0) yield* syncAccounts(job, batch);
    if (pending.length > batch.length) {
      yield* enqueue([roundJobOf(job.userId, job)]);
      return;
    }
    yield* finishRound(job);
  }).pipe((work) => forUser(job.userId, work));

/**
 * Final attempt failed: whatever is still pending is recorded failed, so no round stays pending.
 * The reason can be a database error's text: it stays with the buried job and the log.
 */
const giveUpRound = (job: RoundRef): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const abandoned = yield* db.syncRounds.abandon({
      portfolioId: job.portfolioId,
      roundId: job.roundId,
      failure: GENERIC_FAILURE,
      retentionMs: ROUND_RETENTION_MS,
      jobs: hourlyUserJobs(job.userId).map(bodyOf),
    });
    if (Option.isSome(abandoned)) yield* wakeWorker;
  }).pipe((work) => forUser(job.userId, work));

export const syncRoundJob = defineJob({
  kind: "sync-round",
  payload: SyncRoundPayload,
  run: runRound,
  onGiveUp: giveUpRound,
  timeoutMs: SYNC_ROUND_TIMEOUT_MS,
});

// Bodies queued by the version that ran one job per account can outlive the deploy: each runs its whole round.
export const legacySyncAccountJob = defineJob({
  kind: "sync-account",
  payload: { ...SyncRoundPayload, accountId: Schema.NonEmptyString },
  run: runRound,
  onGiveUp: giveUpRound,
  timeoutMs: SYNC_ROUND_TIMEOUT_MS,
});

const SyncFollowUpPayload = {
  userId: Schema.NonEmptyString,
  accountId: Schema.NonEmptyString,
  /** The `retryAt` of the issue that queued it: any other issue means a sync ran since. */
  retryAt: Schema.Number,
};

/**
 * The one attempt a rate limit with a known wait queues for after it: it reads again only the
 * wallets left unread, keeps the others' rows, and never queues another, so a key that stays
 * limited waits for the next round instead of looping.
 */
const runFollowUp = (
  job: Schema.Struct.Type<typeof SyncFollowUpPayload>,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const issue = yield* (yield* Database).accounts.getSyncIssue(job.accountId);
    if (issue?.retryAt !== job.retryAt) {
      log.info("sync follow-up skipped: synced since", { accountId: job.accountId });
      return;
    }
    const keys = (issue.wallets ?? []).flatMap((w) => (w.wallet === undefined ? [] : [w.wallet]));
    yield* syncAndRecord(
      job.userId,
      {
        only: new Set([job.accountId]),
        wallets: keys.length > 0 ? new Map([[job.accountId, new Set(keys)]]) : undefined,
      },
      false,
      () => Effect.void,
    );
  }).pipe((work) => forUser(job.userId, work));

export const syncFollowUpJob = defineJob({
  kind: "sync-follow-up",
  payload: SyncFollowUpPayload,
  run: runFollowUp,
  // A failed run would retry on the job's own backoff, past the moment the issue names.
  maxAttempts: 1,
  timeoutMs: SYNC_ROUND_TIMEOUT_MS,
});
