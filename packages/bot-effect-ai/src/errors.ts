import { BrainError, type BrainFailure, type Usage } from "@folio/bot";
import type { AiError } from "effect/ai";

const REQUEST_TIMEOUT_STATUS = 408;
const PAYMENT_REQUIRED_STATUS = 402;

export const NOT_FOUND_STATUS = 404;

/** The model call named a model this key cannot use; told to the owner with the model's id. */
export const UNKNOWN_MODEL = "unknown-model";

export interface Diagnosis {
  readonly failure: BrainFailure;
  readonly label: string;
}

/** What only one provider's error shapes can tell; `undefined` leaves it to the shared rules. */
export type Diagnose = (
  reason: AiError.AiErrorReason,
  status: number | undefined,
) => Diagnosis | typeof UNKNOWN_MODEL | undefined;

export const OUT_OF_CREDIT: Diagnosis = { failure: "budget", label: "out of credit" };

const LABELS: Partial<Record<AiError.AiErrorReason["_tag"], string>> = {
  RateLimitError: "rate limited",
  QuotaExhaustedError: "quota exhausted",
  AuthenticationError: "authentication failed",
  ContentPolicyError: "refused by content policy",
  InvalidRequestError: "request rejected",
  InternalProviderError: "provider unavailable",
  NetworkError: "network error",
  InvalidResponseError: "unreadable provider response",
  InvalidOutputError: "unreadable model output",
};

/** What the owner is told about a failed run: the kind of trouble, never the provider's words. */
export type BrainCause = "unavailable" | "key-rejected" | "rate-limited" | "refused" | "unreadable";

const CAUSES: Partial<Record<AiError.AiErrorReason["_tag"], BrainCause>> = {
  RateLimitError: "rate-limited",
  QuotaExhaustedError: "key-rejected",
  AuthenticationError: "key-rejected",
  ContentPolicyError: "refused",
  InvalidRequestError: "refused",
  InternalProviderError: "unavailable",
  NetworkError: "unavailable",
  InvalidResponseError: "unreadable",
  InvalidOutputError: "unreadable",
};

const CAUSE_OF_LABEL = new Map<string, BrainCause>([
  ...Object.entries(CAUSES).flatMap(([tag, cause]): [string, BrainCause][] => {
    const label = LABELS[tag as AiError.AiErrorReason["_tag"]];
    return label === undefined ? [] : [[label, cause]];
  }),
  [OUT_OF_CREDIT.label, "key-rejected"],
]);

/**
 * Reads back a failed run's error (`BrainError.message`, as the kernel stores it) into its cause;
 * undefined for anything this package didn't write, such as a crash.
 */
export const brainCause = (message: string): BrainCause | undefined => {
  const detail = message.replace(/^brain \w+: /, "");
  // A model the key can't use was told with its own sentence; a timeout has no label of its own.
  if (detail.startsWith("the model ")) return "refused";
  if (detail.startsWith("UnknownError"))
    return detail.includes("(HTTP 408)") ? "unavailable" : "refused";
  for (const [label, cause] of CAUSE_OF_LABEL) if (detail.startsWith(label)) return cause;
  return undefined;
};

const statusOf = (reason: AiError.AiErrorReason): number | undefined =>
  "http" in reason ? reason.http?.response?.status : undefined;

const failureOf = (reason: AiError.AiErrorReason, status: number | undefined): BrainFailure => {
  switch (reason._tag) {
    case "AuthenticationError":
    case "QuotaExhaustedError":
      return "budget";
    case "RateLimitError":
    case "InternalProviderError":
    case "NetworkError":
      return "retryable";
    case "UnknownError":
      return status === REQUEST_TIMEOUT_STATUS ? "retryable" : "fatal";
    default:
      return "fatal";
  }
};

const sharedDiagnosis = (reason: AiError.AiErrorReason, status: number | undefined): Diagnosis =>
  status === PAYMENT_REQUIRED_STATUS
    ? OUT_OF_CREDIT
    : { failure: failureOf(reason, status), label: LABELS[reason._tag] ?? reason._tag };

/**
 * The library's error carries the upstream message, the response body and the request; only its
 * kind, the HTTP status and the model id we asked for ourselves are safe to keep.
 */
export const toBrainError = (
  error: AiError.AiError,
  usage: Usage,
  diagnose: Diagnose,
  model: string,
): BrainError => {
  const reason = error.reason;
  const status = statusOf(reason);
  const http = status === undefined ? "" : ` (HTTP ${status})`;
  const diagnosed = diagnose(reason, status) ?? sharedDiagnosis(reason, status);
  if (diagnosed === UNKNOWN_MODEL)
    return new BrainError({
      failure: "budget",
      detail: `the model "${model}" does not exist or this key cannot use it${http}; pick another model`,
      usage,
    });
  return new BrainError({ failure: diagnosed.failure, detail: `${diagnosed.label}${http}`, usage });
};
