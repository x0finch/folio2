import type { SyncFailure } from "@folio/db";
import { useTranslations } from "use-intl";

const SENTENCE = {
  auth: "failureAuth",
  "rate-limited": "failureRateLimited",
  blocked: "failureBlocked",
  unavailable: "failureUnavailable",
  refused: "failureRefused",
  parse: "failureParse",
} as const;

/**
 * A failed sync's reason in the reader's language, from the facts the server stored. `retrying`:
 * the caller says when it is tried again, so a rate limit doesn't promise "the next sync".
 */
export function useSyncFailureText(): (
  failure: SyncFailure,
  opts?: { retrying?: boolean },
) => string {
  const t = useTranslations("Sync");
  return (failure, opts) => {
    if (failure.tier === "internal") return t("failureInternal");
    const key =
      failure.tier === "rate-limited" && opts?.retrying
        ? "failureRateLimitedBy"
        : SENTENCE[failure.tier];
    const sentence = t(key, { upstream: failure.upstream });
    return failure.status === undefined ? sentence : `${sentence} (${failure.status})`;
  };
}
