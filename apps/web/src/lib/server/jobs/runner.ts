import type { ClaimedJob } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Cause, Effect, Exit, Result } from "effect";
import { JOB_DEFAULT_TIMEOUT_MS, jobRetryDelayMs } from "./constants";
import type { BoundJob } from "./define";
import type { JobStore } from "./store";

// One step runs one job, and only here is it decided what happens to it: done, retry later, or
// bury. A job claimed with its final attempt already spent (the process died mid-run) is buried
// without running, so a job that keeps killing the process can't loop forever.
const log = getLogger(["folio", "jobs"]);

export interface JobHandlers {
  /** The body bound to its definition, or why it can't run. */
  resolve(body: string): Result.Result<BoundJob, string>;
  /** Runs at the process edge; rejects with the failure, or when `signal` interrupts it. */
  execute<A>(effect: Effect.Effect<A, Error>, signal?: AbortSignal): Promise<A>;
}

const LEASE_EXPIRED = "lease expired";

/**
 * `dropped`: undecodable, deleted without running. `interrupted`: stopped by the signal or the
 * timeout before settling; the row is left exactly as the claim wrote it.
 */
type Outcome = "done" | "dropped" | "retry" | "buried" | "interrupted";

/** `giveUpError`: the give-up step itself failed; the job is buried anyway. */
export interface StepResult {
  readonly ran: {
    readonly id: number;
    readonly attempts: number;
    readonly outcome: Outcome;
    readonly interruptedBy?: string;
    readonly giveUpError?: string;
  } | null;
}

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// Shown on the round panel: one sentence, not a Cause tree.
const reasonOf = (cause: Cause.Cause<unknown>): string => errorText(Cause.squash(cause));

const NEVER_ABORTED = new AbortController().signal;

export async function runOneDueJob(
  store: JobStore,
  handlers: JobHandlers,
  signal: AbortSignal = NEVER_ABORTED,
): Promise<StepResult> {
  const claimed = await store.claimNext(Date.now(), JOB_DEFAULT_TIMEOUT_MS);
  return { ran: claimed && (await runClaimed(store, claimed, handlers, signal)) };
}

/** Settles one claimed job; never rejects for the job's own failures, only for the ledger's. */
export async function runClaimed(
  store: JobStore,
  claimed: ClaimedJob,
  handlers: JobHandlers,
  signal: AbortSignal = NEVER_ABORTED,
): Promise<NonNullable<StepResult["ran"]>> {
  const { id, attempts } = claimed;
  const resolved = handlers.resolve(claimed.body);
  if (Result.isFailure(resolved)) {
    log.warn("invalid job dropped", { jobId: id, error: resolved.failure });
    await store.done(id);
    return { id, attempts, outcome: "dropped" };
  }
  const job = resolved.success;
  const meta = { kind: job.kind, jobId: id, attempts };

  const bury = async (reason: string): Promise<NonNullable<StepResult["ran"]>> => {
    const giveUpError = await handlers.execute(job.giveUp(reason)).then(
      () => undefined,
      (err: unknown) => errorText(err),
    );
    if (giveUpError !== undefined) log.error("job give-up failed", { ...meta, error: giveUpError });
    await store.bury(id, Date.now(), reason);
    return { id, attempts, outcome: "buried", giveUpError };
  };

  if (attempts > job.maxAttempts) {
    log.error("job never finished its final attempt, burying it", meta);
    return bury(`attempt ${attempts - 1} never finished (runner died mid-job)`);
  }
  // Every claim starts with the default lease; a kind allowed longer must not be claimed again mid-run.
  if (job.timeoutMs > JOB_DEFAULT_TIMEOUT_MS)
    await store.extendLease(id, Date.now() + job.timeoutMs);

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(LEASE_EXPIRED), job.timeoutMs);
  const stop = AbortSignal.any([signal, timeout.signal]);
  let exit: Exit.Exit<void, Error>;
  try {
    exit = await handlers.execute(Effect.exit(job.run), stop);
  } catch (err) {
    // Past its timeout nothing else bounds a job on a long-lived process: it is cut off and left
    // claimed, which the next claim reads as an attempt that never finished.
    if (stop.aborted)
      return { id, attempts, outcome: "interrupted", interruptedBy: String(stop.reason) };
    exit = Exit.die(err);
  } finally {
    clearTimeout(timer);
  }

  if (Exit.isSuccess(exit)) {
    // One line per job with its kind, so the log shows what the worker spent its time on.
    log.info("job done", meta);
    await store.done(id);
    return { id, attempts, outcome: "done" };
  }
  const error = Cause.pretty(exit.cause);
  if (attempts < job.maxAttempts) {
    log.warn("job failed, will retry", { ...meta, error });
    // Backoff counts from settle time: a job that failed after 80s would otherwise retry immediately.
    await store.retryAt(id, Date.now() + jobRetryDelayMs(attempts), reasonOf(exit.cause));
    return { id, attempts, outcome: "retry" };
  }
  log.error("job failed on final attempt, burying it", { ...meta, error });
  return bury(`failed ${attempts} times: ${reasonOf(exit.cause)}`);
}
