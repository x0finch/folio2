import { isFinalAttempt, JOB_LEASE_MS, jobRetryDelayMs } from "./constants";
import type { JobMessage } from "./consume";
import type { JobStore } from "./store";

// One step runs one job. Rows are wrapped as `JobMessage`: ack() deletes, retry() backs off or buries.
// A job claimed with its final attempt already spent (the process died mid-run) is abandoned and
// buried, so a job that keeps killing the process can't loop forever.

export interface JobHandlers {
  /** `signal` aborts when the run must stop: the lease ran out, or the process is shutting down. */
  readonly consume: (message: JobMessage, signal: AbortSignal) => Promise<void>;
  /** Give-up only; the runner buries the job afterwards. */
  readonly abandon: (message: Omit<JobMessage, "ack" | "retry">, reason: string) => Promise<void>;
}

/** `interrupted`: stopped by the signal before settling; the row is left exactly as the claim wrote it. */
type Outcome = "done" | "retry" | "buried" | "interrupted";

/** `abandonError`: the give-up step itself threw; the job is buried anyway. */
export interface StepResult {
  readonly ran: {
    readonly id: number;
    readonly attempts: number;
    readonly outcome: Outcome;
    readonly abandonError?: string;
  } | null;
}

// Undecodable bodies pass through; the consumer's `decodeJob` rejects and acks them.
const parse = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
};

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export async function runOneDueJob(
  store: JobStore,
  handlers: JobHandlers,
  signal: AbortSignal = new AbortController().signal,
): Promise<StepResult> {
  const job = await store.claimNext(Date.now(), JOB_LEASE_MS);
  if (!job) return { ran: null };
  const step = (outcome: Outcome, abandonError?: string): StepResult => ({
    ran: { id: job.id, attempts: job.attempts, outcome, abandonError },
  });

  // Backoff counts from settle time: a job that failed after 80s would otherwise retry immediately.
  const fail = async (error: string): Promise<Outcome> => {
    const now = Date.now();
    if (isFinalAttempt(job.attempts)) {
      await store.bury(job.id, now, error);
      return "buried";
    }
    await store.retryAt(job.id, now + jobRetryDelayMs(job.attempts), error);
    return "retry";
  };

  const base = { id: String(job.id), body: parse(job.body), attempts: job.attempts };

  // The previous (final) attempt never finished: give up and bury, even if give-up throws.
  if (isFinalAttempt(job.attempts - 1)) {
    const reason = `attempt ${job.attempts - 1} never finished (runner died mid-job)`;
    let abandonError: string | undefined;
    try {
      await handlers.abandon(base, reason);
    } catch (err) {
      abandonError = errorText(err);
    }
    await store.bury(job.id, Date.now(), reason);
    return step("buried", abandonError);
  }

  // ack() / retry() only record the consumer's verdict; the ledger write happens after it returns,
  // so a verdict is written once and never from inside the consumer's own fiber.
  const verdict: { settled: "ack" | "retry" | null } = { settled: null };
  let thrown: string | undefined;
  try {
    await handlers.consume(
      {
        ...base,
        ack: () => {
          verdict.settled ??= "ack";
        },
        retry: () => {
          verdict.settled ??= "retry";
        },
      },
      signal,
    );
  } catch (err) {
    thrown = errorText(err);
  }
  if (verdict.settled === "ack") {
    await store.done(job.id);
    return step("done");
  }
  if (verdict.settled === "retry") return step(await fail("job failed"));
  if (signal.aborted) return step("interrupted");
  // Neither ack nor retry, or a throw → failure, so a job never silently disappears.
  return step(await fail(thrown ?? "consumer settled neither ack nor retry"));
}
