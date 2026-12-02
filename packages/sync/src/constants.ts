export const RETRY_MAX_ATTEMPTS = 3; // total attempts (1 + 2 retries)
export const RETRY_BASE_MS = 200; // backoff base and jitter ceiling
export const RETRY_MAX_MS = 5000; // longest one wait may be; a longer Retry-After ends the attempt
export const SYNC_CONCURRENCY = 6; // per-user account fetch concurrency; headroom for provider rate limits
export const FETCH_TIMEOUT_MS = 20_000; // timeout for a single fetch attempt
