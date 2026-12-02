import { and, asc, count, eq, isNotNull, isNull, lt, lte, min, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import { jobs, scheduleTicks } from "../schema";

// The background job ledger and the schedule bookkeeping. Ownerless: the worker runs for every user, and a body is opaque here.

const ERROR_MAX_CHARS = 500;

export interface NewJob {
  readonly body: string;
  readonly runAt: number;
}

/** `attempts` already includes this claim (1-based). */
export interface ClaimedJob {
  readonly id: number;
  readonly body: string;
  readonly attempts: number;
}

export const makeJobStore = (client: DbClient["Service"]) => {
  return {
    add: (batch: readonly NewJob[]): Effect.Effect<void> =>
      batch.length === 0
        ? Effect.void
        : Effect.asVoid(client.query((db) => db.insert(jobs).values([...batch]))),

    /**
     * Claims the earliest due job: counts the attempt and pushes `run_at` out by the lease, in one statement.
     * Counting before running is what lets the runner recognise a final attempt that died mid-run.
     * `SKIP LOCKED` keeps two claimers from waiting on, or taking, the same row.
     */
    claimNext: (now: number, leaseMs: number): Effect.Effect<ClaimedJob | null> =>
      Effect.map(
        client.query((db) =>
          db
            .update(jobs)
            .set({ attempts: sql`${jobs.attempts} + 1`, runAt: now + leaseMs })
            .where(
              eq(
                jobs.id,
                db
                  .select({ id: jobs.id })
                  .from(jobs)
                  .where(and(isNull(jobs.deadAt), lte(jobs.runAt, now)))
                  .orderBy(asc(jobs.runAt), asc(jobs.id))
                  .limit(1)
                  .for("update", { skipLocked: true }),
              ),
            )
            .returning({ id: jobs.id, body: jobs.body, attempts: jobs.attempts }),
        ),
        (rows) => rows[0] ?? null,
      ),

    /** Moves a claimed job's lease: a kind allowed longer than the claim's lease must not be claimed again mid-run. */
    extendLease: (id: number, runAt: number): Effect.Effect<void> =>
      Effect.asVoid(client.query((db) => db.update(jobs).set({ runAt }).where(eq(jobs.id, id)))),

    done: (id: number): Effect.Effect<void> =>
      Effect.asVoid(client.query((db) => db.delete(jobs).where(eq(jobs.id, id)))),

    retryAt: (id: number, runAt: number, error: string): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db
            .update(jobs)
            .set({ runAt, lastError: error.slice(0, ERROR_MAX_CHARS) })
            .where(eq(jobs.id, id)),
        ),
      ),

    /** Kept for inspection, never claimed again. */
    bury: (id: number, now: number, error: string): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db
            .update(jobs)
            .set({ deadAt: now, lastError: error.slice(0, ERROR_MAX_CHARS) })
            .where(eq(jobs.id, id)),
        ),
      ),

    /** Hands a claimed job back unrun: due at `now`, and the claim's attempt is not counted. */
    release: (id: number, now: number): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db
            .update(jobs)
            .set({ runAt: now, attempts: sql`greatest(${jobs.attempts} - 1, 0)` })
            .where(and(eq(jobs.id, id), isNull(jobs.deadAt))),
        ),
      ),

    nextRunAt: (): Effect.Effect<number | null> =>
      Effect.map(
        client.query((db) =>
          db
            .select({ at: min(jobs.runAt) })
            .from(jobs)
            .where(isNull(jobs.deadAt)),
        ),
        (rows) => rows[0]?.at ?? null,
      ),

    pruneDead: (before: number): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db.delete(jobs).where(and(isNotNull(jobs.deadAt), lt(jobs.deadAt, before))),
        ),
      ),

    counts: (): Effect.Effect<{ pending: number; dead: number }> =>
      Effect.map(
        client.query((db) =>
          db
            .select({
              pending: count(sql`case when ${jobs.deadAt} is null then 1 end`),
              dead: count(jobs.deadAt),
            })
            .from(jobs),
        ),
        (rows) => rows[0] ?? { pending: 0, dead: 0 },
      ),
  };
};

export const makeScheduleStore = (client: DbClient["Service"]) => {
  return {
    lastTick: (schedule: string): Effect.Effect<number | null> =>
      Effect.map(
        client.query((db) =>
          db
            .select({ lastTick: scheduleTicks.lastTick })
            .from(scheduleTicks)
            .where(eq(scheduleTicks.schedule, schedule)),
        ),
        (rows) => rows[0]?.lastTick ?? null,
      ),

    /** Moves the schedule forward to `tick`; false when it was already there or past it, so a tick is recorded once. */
    advance: (schedule: string, tick: number): Effect.Effect<boolean> =>
      Effect.map(
        client.query((db) =>
          db
            .insert(scheduleTicks)
            .values({ schedule, lastTick: tick })
            .onConflictDoUpdate({
              target: scheduleTicks.schedule,
              set: { lastTick: tick },
              setWhere: lt(scheduleTicks.lastTick, tick),
            })
            .returning({ schedule: scheduleTicks.schedule }),
        ),
        (rows) => rows.length > 0,
      ),
  };
};
