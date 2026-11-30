import { BrainError, type BrainFailure, type Usage } from "@folio/bot";
import type { AiError } from "effect/ai";

const REQUEST_TIMEOUT_STATUS = 408;
const PAYMENT_REQUIRED_STATUS = 402;
const BILLING_ERROR_TYPE = "billing_error";
/** Anthropic reports an empty credit balance as a plain 400 `invalid_request_error`. */
const NO_CREDIT = /credit balance/i;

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

const outOfCredit = (reason: AiError.AiErrorReason): boolean => {
  if (reason._tag !== "InvalidRequestError" && reason._tag !== "UnknownError") return false;
  if (statusOf(reason) === PAYMENT_REQUIRED_STATUS) return true;
  if (reason.metadata?.anthropic?.errorType === BILLING_ERROR_TYPE) return true;
  return NO_CREDIT.test(reason.description ?? "");
};

const failureOf = (reason: AiError.AiErrorReason): BrainFailure => {
  if (outOfCredit(reason)) return "budget";
  switch (reason._tag) {
    case "AuthenticationError":
    case "QuotaExhaustedError":
      return "budget";
    case "RateLimitError":
    case "InternalProviderError":
    case "NetworkError":
      return "retryable";
    case "UnknownError":
      return statusOf(reason) === REQUEST_TIMEOUT_STATUS ? "retryable" : "fatal";
    default:
      return "fatal";
  }
};

/**
 * The library's error carries the upstream message, the response body and the request; only its
 * kind and the HTTP status are safe to keep.
 */
export const toBrainError = (error: AiError.AiError, usage: Usage): BrainError => {
  const reason = error.reason;
  const failure = failureOf(reason);
  const label = outOfCredit(reason) ? "out of credit" : (LABELS[reason._tag] ?? reason._tag);
  const status = statusOf(reason);
  return new BrainError({
    failure,
    detail: status === undefined ? label : `${label} (HTTP ${status})`,
    usage,
  });
};
