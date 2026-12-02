import type { UpstreamFailure } from "@folio/upstream-basic";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
import type { DbClient } from "../client";
import type { Drizzle } from "../connect";
import { jobs, userCache } from "../schema";

// Sync round state, kept server-side so cron rounds are visible and survive reloads. One
// `user_cache` key per portfolio holding the latest round.
// The heartbeat is the `expires_at` column: unfinished and expired = interrupted (the app decides).
// Every edit is a single statement conditioned on the round id, so a stale job's writes to a newer
// round simply match nothing. Ops that start or end work also insert the jobs that follow from it
// in the same transaction, so a round is never open without the job that runs it.

export type SyncRoundTrigger = "manual" | "cron";

/**
 * `needs-keys` (no credentials yet) is neither success nor failure; `skipped` is an auto round not
 * refetching a still-fresh account (manual rounds never skip). Statuses are JSON strings, so adding one
 * needs no migration.
 */
export type SyncRoundAccountStatus = "pending" | "synced" | "failed" | "needs-keys" | "skipped";

/**
 * Why an account failed, as facts the app words per tier; never upstream text, whose path can hold an
 * address. `internal`: one of our own steps failed, and the detail is only in the server log.
 */
export type SyncFailure = UpstreamFailure | { readonly tier: "internal" };

export interface SyncRoundAccount {
  /** Frozen at round start so a later rename doesn't garble the previous round's report. */
  label: string;
  status: SyncRoundAccountStatus;
  /** Only on `failed`. Rounds written before it held a free-text `error` instead, which nobody reads. */
  failure?: SyncFailure;
}

/** `expiresAt` comes from the row's `expires_at` column, not the JSON. */
export interface SyncRoundRecord {
  roundId: string;
  portfolioId: string;
  trigger: SyncRoundTrigger;
  startedAt: number;
  /** null = not finished; combine with `expiresAt` to tell running from interrupted. */
  finishedAt: number | null;
  /** Round-level failure only; per-account failures live in `accounts`. */
  error?: string;
  accounts: Record<string, SyncRoundAccount>;
  expiresAt: number;
}

/**
 * `round: null` only when the row was deleted between the two statements (user cascade): there is
 * no round to report, so callers mustn't treat it as running.
 */
export type OpenSyncRoundResult =
  | { opened: true; round: SyncRoundRecord }
  | { opened: false; round: SyncRoundRecord | null };

/** `skipped` enters a round already settled: an auto round not refetching a fresh account. */
export interface SyncRoundEntry {
  id: string;
  label: string;
  status?: "skipped";
}

export interface OpenSyncRoundInput {
  portfolioId: string;
  roundId: string;
  trigger: SyncRoundTrigger;
  accounts: readonly SyncRoundEntry[];
  /** Heartbeat length, chosen by the app: how long without a heartbeat counts as dead is sync policy. */
  ttlMs: number;
  /** A round with nothing pending opens already finished, kept this long. */
  retentionMs: number;
  /** Job bodies inserted, due now, in the same transaction, and only if this call opened the round. */
  jobs: readonly string[];
}

export interface ResumeSyncRoundInput {
  portfolioId: string;
  roundId: string;
  ttlMs: number;
}

export interface SettleSyncRoundInput {
  portfolioId: string;
  roundId: string;
  accountId: string;
  status: Exclude<SyncRoundAccountStatus, "pending">;
  failure?: SyncFailure;
  ttlMs: number;
}

export interface EnlistSyncRoundInput {
  portfolioId: string;
  roundId: string;
  accounts: readonly SyncRoundEntry[];
  ttlMs: number;
  /** Inserted in the same transaction, only if the accounts were enlisted. */
  jobs: readonly string[];
}

export interface FinishSyncRoundInput {
  portfolioId: string;
  roundId: string;
  /** Longer retention after finishing; the next round overwrites the key anyway. */
  retentionMs: number;
  /** Inserted in the same transaction, only if this call finished the round. */
  jobs: readonly string[];
}

export interface AbandonSyncRoundInput extends FinishSyncRoundInput {
  /** Recorded on every account still pending. */
  failure: SyncFailure;
}

const keyOf = (portfolioId: string) => `sync-round:${portfolioId}`;

type StoredRound = Omit<SyncRoundRecord, "expiresAt">;

// The value is edited in SQL as `json`, not `jsonb`: `json` keeps object keys in the order they were
// written, and the app shows a round's accounts in that (roster) order. `jsonb` would sort them.

// Casting a malformed value raises, which would wedge this portfolio's sync forever; fold it to "no
// round" so the next open overwrites it. `CASE` (unlike `AND`) guarantees the cast runs only on
// valid input.
const doc = sql`(case when pg_input_is_valid(${userCache.v}, 'json') then ${userCache.v}::json else '{}'::json end)`;

const jsonText = (value: string) => sql`to_json(${value}::text)`;

const jsonValue = (value: unknown) => sql`${JSON.stringify(value)}::json`;

/**
 * `object` with `key` set to `value` (both `json`): replaced in place, appended when absent, every
 * other key kept in its position.
 */
const jsonSet = (object: SQL, key: SQL, value: SQL): SQL => sql`(
  select json_object_agg(e.key, e.value order by e.ord)
  from (
    select o.key, case when o.key = ${key} then ${value} else o.value end as value, o.ord
    from json_each(${object}) with ordinality as o(key, value, ord)
    union all
    select ${key}, ${value}, null where (${object}) -> ${key} is null
  ) e
)`;

/** `jsonSet` for every key of `patch`: existing keys replaced in place, new ones appended in patch order. */
const jsonMerge = (object: SQL, patch: SQL): SQL => sql`(
  select coalesce(json_object_agg(e.key, e.value order by e.grp, e.ord), '{}'::json)
  from (
    select o.key, coalesce(p.value, o.value) as value, 0 as grp, o.ord
    from json_each(${object}) with ordinality as o(key, value, ord)
    left join json_each(${patch}) as p(key, value) on p.key = o.key
    union all
    select n.key, n.value, 1, n.ord
    from json_each(${patch}) with ordinality as n(key, value, ord)
    where (${object}) -> n.key is null
  ) e
)`;

const entriesOf = (accounts: readonly SyncRoundEntry[]): Record<string, SyncRoundAccount> => {
  const out: Record<string, SyncRoundAccount> = {};
  for (const a of accounts) out[a.id] = { label: a.label, status: a.status ?? "pending" };
  return out;
};

const decode = (row: { v: string; expiresAt: number }): SyncRoundRecord | undefined => {
  try {
    const parsed = JSON.parse(row.v) as StoredRound;
    if (typeof parsed?.roundId !== "string") return undefined;
    return { ...parsed, accounts: parsed.accounts ?? {}, expiresAt: row.expiresAt };
  } catch {
    return undefined;
  }
};

const returned = { v: userCache.v, expiresAt: userCache.expiresAt };

const insertJobs = async (tx: Drizzle, bodies: readonly string[], now: number): Promise<void> => {
  if (bodies.length === 0) return;
  await tx.insert(jobs).values(bodies.map((body) => ({ body, runAt: now })));
};

export const makeSyncRoundStore = (client: DbClient["Service"], userId: string) => {
  const mine = (portfolioId: string) =>
    and(eq(userCache.userId, userId), eq(userCache.k, keyOf(portfolioId)));

  // Every write is conditioned on this, so a racing stale writer becomes a no-op.
  const sameRound = (roundId: string) => sql`${doc} ->> 'roundId' = ${roundId}`;
  // `->>` turns a JSON null into SQL NULL, so this is "absent or null".
  const unfinished = sql`${doc} ->> 'finishedAt' is null`;
  const nonePending = (accounts: SQL) =>
    sql`not exists (select 1 from json_each(${accounts}) as a(id, state) where a.state ->> 'status' = 'pending')`;

  const finished = (object: SQL, now: number): SQL =>
    jsonSet(object, sql`'finishedAt'`, sql`to_json(${now}::bigint)`);

  const read = (portfolioId: string): Effect.Effect<Option.Option<SyncRoundRecord>> =>
    Effect.gen(function* () {
      const rows = yield* client.query((db) =>
        db.select(returned).from(userCache).where(mine(portfolioId)),
      );
      const row = rows[0];
      return Option.fromNullishOr(row ? decode(row) : undefined);
    });

  /** One conditional UPDATE, plus `bodies` inserted in the same transaction when it matched. */
  const updateThenEnqueue = (
    now: number,
    bodies: readonly string[],
    update: (tx: Drizzle) => PromiseLike<{ v: string; expiresAt: number }[]>,
  ): Effect.Effect<Option.Option<SyncRoundRecord>> =>
    Effect.map(
      client.transaction(async (tx) => {
        const rows = await update(tx);
        if (rows[0]) await insertJobs(tx, bodies, now);
        return rows;
      }),
      (rows) => Option.fromNullishOr(rows[0] ? decode(rows[0]) : undefined),
    );

  return {
    /**
     * Idempotent: if a live round (unfinished, unexpired) exists, writes nothing and returns it.
     * The claim is one conditional upsert + RETURNING; on a loss, re-reading yields the winner's round.
     */
    open: (input: OpenSyncRoundInput): Effect.Effect<OpenSyncRoundResult> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const accounts = entriesOf(input.accounts);
        const settled = Object.values(accounts).every((a) => a.status !== "pending");
        const fresh: StoredRound = {
          roundId: input.roundId,
          portfolioId: input.portfolioId,
          trigger: input.trigger,
          startedAt: now,
          finishedAt: settled ? now : null,
          accounts,
        };
        const v = JSON.stringify(fresh);
        const expiresAt = now + (settled ? input.retentionMs : input.ttlMs);

        const won = yield* updateThenEnqueue(now, input.jobs, (tx) =>
          tx
            .insert(userCache)
            .values({ userId, k: keyOf(input.portfolioId), v, expiresAt })
            .onConflictDoUpdate({
              target: [userCache.userId, userCache.k],
              set: { v: sql`excluded.v`, expiresAt: sql`excluded.expires_at` },
              // Overwrite unless the row holds a live round: finished, expired, or not a round at all
              // (bad JSON folds to '{}', so roundId is null; otherwise a bad value wedges opening).
              // `<=` because `expiresAt` means "alive until this instant", same as the cache.
              setWhere: sql`${doc} ->> 'finishedAt' is not null or ${userCache.expiresAt} <= ${now} or ${doc} ->> 'roundId' is null`,
            })
            .returning(returned),
        );
        if (Option.isSome(won)) return { round: won.value, opened: true } as const;

        const existing = yield* read(input.portfolioId);
        return Option.match(existing, {
          // Only a concurrent delete gets here. Return null rather than `fresh`, or the client
          // would poll a round that doesn't exist.
          onNone: () => ({ round: null, opened: false as const }),
          onSome: (round) => ({ round, opened: false as const }),
        });
      }),

    /** A corrupt value reads as none; the next open overwrites it. */
    get: read,

    /**
     * The round a job is about to work on, its heartbeat renewed; none once it is finished or replaced.
     * An expired round resumes too: its job was only late, and the round reads running again.
     */
    resume: (input: ResumeSyncRoundInput): Effect.Effect<Option.Option<SyncRoundRecord>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* client.query((db) =>
          db
            .update(userCache)
            .set({ expiresAt: now + input.ttlMs })
            .where(and(mine(input.portfolioId), sameRound(input.roundId), unfinished))
            .returning(returned),
        );
        return Option.fromNullishOr(rows[0] ? decode(rows[0]) : undefined);
      }),

    /**
     * Records an account's outcome and extends the heartbeat. Only `pending -> final`: unknown
     * account ids don't grow the denominator, and of two runs settling one account the first wins.
     * Finished rounds are untouched, so a late settle can't shrink the retention back to the TTL.
     */
    settle: (input: SettleSyncRoundInput): Effect.Effect<void> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const id = sql`${input.accountId}::text`;
        const accounts = sql`${doc} -> 'accounts'`;
        const settled = jsonSet(sql`${accounts} -> ${id}`, sql`'status'`, jsonText(input.status));
        const account =
          input.failure === undefined
            ? settled
            : jsonSet(settled, sql`'failure'`, jsonValue(input.failure));
        const next = jsonSet(doc, sql`'accounts'`, jsonSet(accounts, id, account));
        yield* client.query((db) =>
          db
            .update(userCache)
            .set({ v: sql`${next}::text`, expiresAt: now + input.ttlMs })
            .where(
              and(
                mine(input.portfolioId),
                sameRound(input.roundId),
                unfinished,
                sql`${accounts} -> ${id} ->> 'status' = 'pending'`,
              ),
            ),
        );
      }),

    /**
     * Adds accounts to a live round (pending unless given a status) and extends the heartbeat. An
     * account already in it is reset, so a single-account sync of a settled account runs it again.
     * A non-live round -> none, nothing written, and the caller opens a new one.
     */
    enlist: (input: EnlistSyncRoundInput): Effect.Effect<Option.Option<SyncRoundRecord>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const patch = JSON.stringify(entriesOf(input.accounts));
        const accounts = jsonMerge(sql`${doc} -> 'accounts'`, sql`${patch}::json`);
        return yield* updateThenEnqueue(now, input.jobs, (tx) =>
          tx
            .update(userCache)
            .set({
              v: sql`${jsonSet(doc, sql`'accounts'`, accounts)}::text`,
              expiresAt: now + input.ttlMs,
            })
            .where(
              and(
                mine(input.portfolioId),
                sameRound(input.roundId),
                unfinished,
                sql`${userCache.expiresAt} > ${now}`,
              ),
            )
            .returning(returned),
        );
      }),

    /**
     * Finishes the round once nothing is pending. One conditional UPDATE: of two concurrent callers
     * only one wins, and read-then-write would lose that. Returns the finished round to the winner.
     */
    finishIfSettled: (input: FinishSyncRoundInput): Effect.Effect<Option.Option<SyncRoundRecord>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* updateThenEnqueue(now, input.jobs, (tx) =>
          tx
            .update(userCache)
            .set({ v: sql`${finished(doc, now)}::text`, expiresAt: now + input.retentionMs })
            .where(
              and(
                mine(input.portfolioId),
                sameRound(input.roundId),
                unfinished,
                nonePending(sql`${doc} -> 'accounts'`),
              ),
            )
            .returning(returned),
        );
      }),

    /** Records every pending account as failed with `error` and finishes the round, in one statement. */
    abandon: (input: AbandonSyncRoundInput): Effect.Effect<Option.Option<SyncRoundRecord>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const failed = jsonSet(
          jsonSet(sql`a.value`, sql`'status'`, sql`'"failed"'::json`),
          sql`'failure'`,
          jsonValue(input.failure),
        );
        const accounts = sql`(
          select coalesce(json_object_agg(a.key, case when a.value ->> 'status' = 'pending' then ${failed} else a.value end order by a.ord), '{}'::json)
          from json_each(${doc} -> 'accounts') with ordinality as a(key, value, ord)
        )`;
        const next = finished(jsonSet(doc, sql`'accounts'`, accounts), now);
        return yield* updateThenEnqueue(now, input.jobs, (tx) =>
          tx
            .update(userCache)
            .set({ v: sql`${next}::text`, expiresAt: now + input.retentionMs })
            .where(and(mine(input.portfolioId), sameRound(input.roundId), unfinished))
            .returning(returned),
        );
      }),
  };
};
