/** Runs before a job is buried (the row stays, marked dead), unless its definition says otherwise. */
export const JOB_DEFAULT_MAX_ATTEMPTS = 4;

/** Exponential backoff base; doubles each retry. */
const JOB_RETRY_BASE_DELAY_MS = 30_000;

/** Delay after failed `attempt` (30s → 60s → 120s). */
export const jobRetryDelayMs = (attempt: number): number =>
  JOB_RETRY_BASE_DELAY_MS * 2 ** (Math.max(attempt, 1) - 1);

export const JOB_RETRY_MAX_DELAY_MS = jobRetryDelayMs(JOB_DEFAULT_MAX_ATTEMPTS - 1);

/** One `sync-account` attempt: 3 upstream tries × 20s timeout + backoff ≈ 70s, plus 10s for the database. */
export const SYNC_ATTEMPT_BUDGET_MS = 80_000;

/** Delay between due time and actual start, excluding backlog (the worker runs one job at a time). */
export const SCHEDULING_SLACK_MS = 10_000;

/**
 * How long one attempt may run unless its definition says otherwise, and the lease every claim
 * starts with (the kind is known only once the body is read). Sized for `sync-account`, the bulk of
 * the jobs. The attempt is counted at claim time, so a process killed mid-run re-claims after the
 * lease, and an unfinished final attempt is buried instead of rerun.
 */
export const JOB_DEFAULT_TIMEOUT_MS = SYNC_ATTEMPT_BUDGET_MS + SCHEDULING_SLACK_MS;

/** Worst case from first run to final give-up: 4 × 80 + (30 + 60 + 120) + 3 × 10 = 560s. */
export const SYNC_RETRY_CHAIN_MS =
  JOB_DEFAULT_MAX_ATTEMPTS * SYNC_ATTEMPT_BUDGET_MS +
  // Geometric sum of backoffs 1..n = base × (2^n − 1).
  JOB_RETRY_BASE_DELAY_MS * (2 ** (JOB_DEFAULT_MAX_ATTEMPTS - 1) - 1) +
  (JOB_DEFAULT_MAX_ATTEMPTS - 1) * SCHEDULING_SLACK_MS;

export const DEAD_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** How long an idle worker sleeps before looking at the ledger unprompted. */
export const WORKER_IDLE_POLL_MS = 30_000;

/** How long shutdown lets a running job finish before interrupting it and releasing its claim. */
export const WORKER_SHUTDOWN_GRACE_MS = 20_000;

/**
 * Delay for jobs that read the latest snapshot (`platforms` / `defi-logos`) so they run after the
 * same user's `sync-account` lands. Best-effort cache warming, so lateness costs nothing.
 */
export const AFTER_SYNC_DELAY_MS = 120_000;

// Big price work is split across runs: the worker runs one job at a time, so one user's long
// refresh or backfill must not hold up everyone's sync, and a retry repeats only its own share.

/** Ids one `prices` run refreshes: ten batches of 100 per endpoint. */
export const PRICES_IDS_PER_RUN = 1000;

/**
 * 20 calls at the keyless CoinGecko rate (10 a minute) take two minutes before any retry; the
 * default lease would cut a full run off.
 */
export const PRICES_TIMEOUT_MS = 5 * 60_000;

/**
 * Range requests (each ≤ 365 days) one `daily-prices` run spends; fiat windows count as 2. A
 * multi-year backfill relays the rest to a follow-up job.
 */
export const DAILY_PRICES_CALLS_PER_RUN = 8;

/** One multi-megabyte coin-list fetch, then a diff write of tens of thousands of rows. */
export const REF_INDEX_TIMEOUT_MS = 10 * 60_000;

/** The ref index refreshes daily; older than this at start-up means the daily run kept failing, so it runs now. */
export const REF_INDEX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
