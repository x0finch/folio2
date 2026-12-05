import {
  type AccountSyncIssue,
  Database,
  type DbRequest,
  type SyncFailure,
  type SyncRoundAccountStatus,
  type SyncRoundEntry,
} from "@folio/db";
import { type AccountSyncResult, SYNC_CONCURRENCY } from "@folio/sync";
import { Clock, Effect } from "effect";
import { dataFreshness } from "@/lib/core/sync-status";
import { namedFailure } from "@/lib/server/errors";
import { SYNC_ACCOUNT_BUDGET_MS, SYNC_ROUND_TIMEOUT_MS } from "@/lib/server/jobs/constants";
import { scopedMembership } from "@/lib/server/portfolio/scope";
import { GENERIC_FAILURE, isSyncableAccount } from "./status";

// What a round holds and how its outcomes read: the roster, which accounts an auto round skips,
// and how far one run of the round's job gets.

/** Retention after finish; the next round overwrites it anyway. */
export const ROUND_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Accounts one run of a round's job takes on. Started greedily on `SYNC_CONCURRENCY` slots, n
 * accounts that each finish within the budget all finish within (n / slots + 1) budgets; one more
 * budget is left for the database work around them, inside the run's timeout.
 */
export const SYNC_ROUND_ACCOUNTS_PER_RUN =
  SYNC_CONCURRENCY * (Math.floor(SYNC_ROUND_TIMEOUT_MS / SYNC_ACCOUNT_BUDGET_MS) - 2);

export interface PortfolioRoster {
  portfolioId: string;
  roster: SyncRoundEntry[];
}

/**
 * Portfolio members ∧ active ∧ non-manual, the same predicate as the header summary, so the panel's
 * `x / N` matches.
 */
export const rosterFor = (
  portfolioId: string | undefined,
): Effect.Effect<PortfolioRoster, never, Database | DbRequest> =>
  Effect.gen(function* () {
    const scope = yield* scopedMembership(portfolioId);
    return {
      portfolioId: scope.selectedId,
      roster: scope.accounts
        .filter(isSyncableAccount)
        .filter((a) => scope.has(a.id))
        .map((a) => ({ id: a.id, label: a.label })),
    };
  });

/**
 * Every portfolio's roster from one read: per-portfolio reads would cost P queries and could put an
 * account in two rounds (or none) if it moves mid-loop. Unassigned accounts fall back to the default.
 */
export const everyRoster = (): Effect.Effect<PortfolioRoster[], never, Database | DbRequest> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const defaultPf = yield* db.portfolios.ensureDefault();
    const [portfolios, memberships, accounts] = yield* Effect.all(
      [db.portfolios.list(), db.portfolios.listMemberships(), db.accounts.list()],
      { concurrency: 3 },
    );
    const portfolioOf = new Map(memberships.map((m) => [m.accountId, m.portfolioId]));
    const rosters = new Map<string, SyncRoundEntry[]>(portfolios.map((pf) => [pf.id, []]));
    for (const a of accounts.filter(isSyncableAccount)) {
      // Can't miss under FK cascade; if it does, skip rather than open a round nobody reads.
      rosters.get(portfolioOf.get(a.id) ?? defaultPf.id)?.push({ id: a.id, label: a.label });
    }
    return portfolios.map((pf) => ({ portfolioId: pf.id, roster: rosters.get(pf.id) ?? [] }));
  });

/**
 * An auto round enters accounts with fresh data as `skipped`, so they are never fetched. Database
 * only, no network; manual and scheduled rounds run everything. `withinMs` narrows "fresh" to a
 * sync that recent, for a caller that asked for new data and only needs to be kept from hammering.
 */
export const skipFresh = (
  roster: readonly SyncRoundEntry[],
  withinMs?: number,
): Effect.Effect<SyncRoundEntry[], never, Database | DbRequest> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const latest = yield* (yield* Database).snapshots.latest();
    const takenAtById = new Map(latest.map((s) => [s.snapshot.accountId, s.snapshot.takenAt]));
    // Same `dataFreshness` as the pill and the auto-sync trigger. Future timestamps (clock skew)
    // count as fresh rather than stale.
    const fresh = (takenAt: number | null): boolean =>
      withinMs === undefined
        ? dataFreshness(takenAt, now) === "fresh"
        : takenAt !== null && now - takenAt < withinMs;
    return roster.map((a) =>
      fresh(takenAtById.get(a.id) ?? null) ? { ...a, status: "skipped" as const } : a,
    );
  });

export const isPending = (entry: SyncRoundEntry): boolean => entry.status === undefined;

/**
 * `skipped` here can only mean missing creds: manual accounts never enter a round. A new skip kind
 * would show as "needs keys" — change this line then.
 */
export const outcomeOf = (
  r: AccountSyncResult,
): { status: Exclude<SyncRoundAccountStatus, "pending">; failure?: SyncFailure } => {
  if (r.ok) return { status: "synced" };
  if (r.skipped) return { status: "needs-keys" };
  return { status: "failed", failure: namedFailure(r.failure ?? GENERIC_FAILURE) };
};

/** How long after an upstream's rate-limit hold ends its follow-up attempt runs. */
const FOLLOW_UP_AFTER_HOLD_MS = 5_000;

/**
 * The longest wait the upstream asked for among what it refused; undefined when it refused nothing
 * for a rate limit with a known Retry-After.
 */
const retryAfterOf = (r: AccountSyncResult): number | undefined => {
  const waits = r.ok
    ? (r.unread ?? []).flatMap((u) => (u.retryAfterMs === undefined ? [] : [u.retryAfterMs]))
    : r.retryAfterMs === undefined
      ? []
      : [r.retryAfterMs];
  return waits.length === 0 ? undefined : Math.max(...waits);
};

/**
 * What the account keeps of a sync's outcome until the next one: `null` for a clean sync,
 * `undefined` to leave it as it is (a skip learns nothing about the upstream). With `followUp`,
 * a rate limit that said how long to wait gets `retryAt`: when its one follow-up attempt runs.
 */
export const issueOf = (
  r: AccountSyncResult,
  at: number,
  { followUp }: { followUp: boolean },
): AccountSyncIssue | null | undefined => {
  if (r.skipped) return undefined;
  const wait = followUp ? retryAfterOf(r) : undefined;
  const retry = wait === undefined ? {} : { retryAt: at + wait + FOLLOW_UP_AFTER_HOLD_MS };
  if (!r.ok) return { at, failure: namedFailure(r.failure ?? GENERIC_FAILURE), ...retry };
  // A wallet that failed for good leaves the account as partly read as one that blinked.
  const notRead = [...(r.unread ?? []), ...(r.missed ?? [])];
  const [first] = notRead;
  if (!first) return null;
  return {
    at,
    failure: namedFailure(first.failure),
    wallets: notRead.map(({ name, wallet, since }) =>
      since === undefined ? { name, wallet } : { name, wallet, since },
    ),
    ...retry,
  };
};
