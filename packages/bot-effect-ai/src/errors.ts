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
