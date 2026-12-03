// Shared Effect transport for upstream clients (rate-limit → send → classify into the
// `@folio/upstream-basic` tiers). Retry policy lives in `@folio/sync`, around a whole fetch incl. its
// timeout; retrying here too would multiply attempts.

export { binanceBalance } from "./balance/binance/upstream";
export { blockbookBalance } from "./balance/blockbook/upstream";
export { bybitBalance } from "./balance/bybit/upstream";
export { coinstatsBalance } from "./balance/coinstats/upstream";
export { configNeeds, decodeCustomConfig } from "./balance/custom/config";
export { customBalance } from "./balance/custom/upstream";
export { hyperliquidBalance } from "./balance/hyperliquid/upstream";
export { okxBalance } from "./balance/okx/upstream";
export { rabbyBalance } from "./balance/rabby/upstream";
export { zerionBalance } from "./balance/zerion/upstream";
export { DEPLOYMENT_ENV_NAMES, REQUIRED_DEPLOYMENT_KEYS, upstreamLabel } from "./deployment-keys";
export { ID as COINGECKO_ID } from "./market/coingecko/constants";
export { coinGeckoUpstreamLayers } from "./market/coingecko/layers";
export { hmacSha256 } from "./runtime/crypto";
export { HttpFailure, type HttpFailureKind, SigningFailure, summaryOf } from "./runtime/errors";
export {
  type HttpConfig,
  makeRequester,
  type Outbound,
  type Requester,
  type RequestOptions,
} from "./runtime/http";
export { FolioHttpClient } from "./runtime/http-client";
export { guardedFetch, isPrivateAddress } from "./runtime/outbound-guard";
export {
  make as makeRateLimit,
  type RateLimitOptions,
  type RateLimitScope,
  RateLimitScopeOverride,
} from "./runtime/ratelimit";
export { maybe } from "./runtime/schema";
export {
  type StaleTolerantCache,
  type StaleTolerantCacheOptions,
  staleTolerantCache,
} from "./runtime/stale-cache";
