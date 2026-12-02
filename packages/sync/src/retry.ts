import type { AccountSafe } from "@folio/db";
import type { UpstreamNeeds } from "@folio/upstream-basic";
import {
  isRetryable,
  retryAfterOf,
  type UpstreamError,
  UpstreamUnavailableError,
} from "@folio/upstream-basic";
import { FetchMemo } from "@folio/upstream-basic/ports";
import { Data, Duration, Effect, Schedule } from "effect";
import { FETCH_TIMEOUT_MS, RETRY_BASE_MS, RETRY_MAX_ATTEMPTS, RETRY_MAX_MS } from "./constants";
import type { SyncDepError } from "./errors";
import { BalanceSource } from "./services";
import type { FetchOutcome, OkOutcome } from "./types";

// Some wallets answered and some blinked: worth another try for the blinked ones, and if the tries
// run out, the outcome is kept as it is.
class PartialFetch extends Data.TaggedError("PartialFetch")<{
  readonly outcome: OkOutcome;
  readonly error: UpstreamError;
}> {}

type FetchError = UpstreamError | SyncDepError | PartialFetch;

const upstreamErrorOf = (error: FetchError): UpstreamError | undefined =>
  error._tag === "SyncDepError" ? undefined : error._tag === "PartialFetch" ? error.error : error;

const retryAfter = (error: FetchError): number | undefined => {
  const upstream = upstreamErrorOf(error);
  return upstream === undefined ? undefined : retryAfterOf(upstream);
};

// A Retry-After longer than one wait may be is not retried early: the attempt ends rate-limited
// and the next round asks again.
const retryable = (error: FetchError): boolean => {
  const upstream = upstreamErrorOf(error);
  if (upstream === undefined || !isRetryable(upstream)) return false;
  const suggested = retryAfterOf(upstream);
  return suggested === undefined || suggested <= RETRY_MAX_MS;
};

const retryPolicy = Schedule.exponential(Duration.millis(RETRY_BASE_MS)).pipe(
  // Keyed on `_tag` via `isRetryable`, so a new tag fails to compile instead of silently not
  // retrying.
  Schedule.while(({ input }: Schedule.Metadata<Duration.Duration, FetchError>) => retryable(input)),
  // Honour Retry-After when given (`retryable` already refused one above the cap), else
  // exponential clamped to the cap.
  Schedule.modifyDelay(({ input, duration }) => {
    const suggested = retryAfter(input);
    return Effect.succeed(
      suggested !== undefined
        ? Duration.millis(suggested)
        : Duration.min(Duration.millis(RETRY_MAX_MS), duration),
    );
  }),
  // Additive jitter (+0-200ms) so 6 concurrent 429s don't wake together; Effect's multiplicative jittered could undercut the base.
  Schedule.addDelay(() => Effect.sync(() => Duration.millis(Math.random() * RETRY_BASE_MS))),
  (backoff) => Schedule.max([backoff, Schedule.recurs(RETRY_MAX_ATTEMPTS - 1)]),
  // `attempt` counts retries from 1. Re-check the predicate: the schedule still emits on the step
  // that gives up, and tap can't tell "again" from "give up".
  Schedule.tap(({ input, attempt }: Schedule.Metadata<Duration.Duration, FetchError>) =>
    retryable(input) && attempt < RETRY_MAX_ATTEMPTS
      ? Effect.logWarning("provider call retrying").pipe(
          Effect.annotateLogs({
            attempt,
            // Log `_tag`: it is the retry criterion itself.
            reason: upstreamErrorOf(input)?._tag,
            partial: input._tag === "PartialFetch",
            retryAfterMs: retryAfter(input),
          }),
        )
      : Effect.void,
  ),
);

// Rate limits first: their Retry-After is what the backoff reads.
const retryReasonOf = (outcome: OkOutcome): UpstreamError | undefined => {
  const errors = (outcome.unread ?? []).map((u) => u.error);
  return errors.find((e) => e._tag === "UpstreamRateLimitError") ?? errors[0];
};

const once = (
  account: AccountSafe,
  stored: Record<string, string>,
): Effect.Effect<FetchOutcome, FetchError, BalanceSource | UpstreamNeeds | FetchMemo> =>
  Effect.flatMap(BalanceSource, (source) => source.fetch(account, stored)).pipe(
    // Timeout maps to unreachable (retryable), keeping the error channel UpstreamError.
    Effect.timeoutOrElse({
      duration: Duration.millis(FETCH_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new UpstreamUnavailableError({ upstream: account.connectorId, where: "(timeout)" }),
        ),
    }),
    Effect.flatMap((outcome) => {
      const reason = outcome.status === "ok" ? retryReasonOf(outcome) : undefined;
      return outcome.status === "ok" && reason !== undefined
        ? Effect.fail(new PartialFetch({ outcome, error: reason }))
        : Effect.succeed(outcome);
    }),
  );

// Only the fetch is retried; the snapshot write is not. Reads that succeeded stay remembered
// across the tries, so a retry asks only for what failed.
export const fetchBalancesWithRetry = (
  account: AccountSafe,
  stored: Record<string, string>,
): Effect.Effect<FetchOutcome, UpstreamError | SyncDepError, BalanceSource | UpstreamNeeds> =>
  Effect.suspend(() =>
    Effect.retry(once(account, stored), retryPolicy).pipe(
      Effect.provideService(FetchMemo, new Map<string, unknown>()),
    ),
  ).pipe(Effect.catchTag("PartialFetch", (partial) => Effect.succeed(partial.outcome)));
