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

/** A failed sync's reason in the reader's language, from the facts the server stored. */
export function useSyncFailureText(): (failure: SyncFailure) => string {
  const t = useTranslations("Sync");
  return (failure) => {
    if (failure.tier === "internal") return t("failureInternal");
    const sentence = t(SENTENCE[failure.tier], { upstream: failure.upstream });
    return failure.status === undefined ? sentence : `${sentence} (${failure.status})`;
  };
}
