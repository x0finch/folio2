import type {
  PlatformMeta,
  RefIndexFetch,
  TokenPrice,
  TokenPricePoint,
  TokenRef,
  UpstreamToken,
} from "@folio/oracle-basic";
import type { Effect } from "effect";
import type { UpstreamError } from "./errors";

// Upstream ports (network), split by capability. The contract layer does not know who the upstream is: the implementation is injected as a
// Layer, so there is no apiKey, endpoint or DTO here; each upstream translates our chain identifiers into its own addressing. Prices are always USD.
// Errors are the six `UpstreamError` tiers: the consumer degrades to the local old value on any of them, and catching by tag means
// "upstream down" is swallowed while our own bugs still blow up.
// `R` is `never`: the adapter's Layer provides the client and `HttpClient` itself, so no `Outbound` leaks into the service layer.

// Id the adapter reports, same as `BalanceUpstream.id` (lowercase slug); it is the namer of the tokenRefs it produces and the global map's `namer` column.
interface UpstreamIdentity {
  readonly id: string;
}

// Catalogue / discovery face: top-N warm + keyword search (both need the full catalogue).
export interface TokenMetaUpstream extends UpstreamIdentity {
  // One row with price + change + rank + name + logo; feeds the warm blob.
  fetchMarkets(opts: { topN: number }): Effect.Effect<UpstreamToken[], UpstreamError>;
  // Search by keyword (token picker disambiguation).
  searchTokens(query: string): Effect.Effect<UpstreamToken[], UpstreamError>;
}

// Point-lookup face: refresh prices / fetch history by known ref; needs no catalogue.
export interface PriceUpstream extends UpstreamIdentity {
  fetchPrices(refs: readonly TokenRef[]): Effect.Effect<Map<TokenRef, TokenPrice>, UpstreamError>;
  // Whole rows (symbol / name / logo, maybe price) for known refs in a batch. Needed because upstream is the authority for these three fields:
  // rows are built from connector metadata, and an on-chain contract's symbol is a deployer string that can be stale (MATIC after the POL rename)
  // though the contract ref was recognised by address; overwriting with upstream's value removes the ambiguity. Unlisted refs are absent (not an error).
  fetchTokens(refs: readonly TokenRef[]): Effect.Effect<UpstreamToken[], UpstreamError>;
  // One upstream call per ref per range, raw observation points ascending (granularity per upstream; day-normalisation is in the service layer).
  // `vsCurrency` defaults to USD; fiat history derivation passes `<code>` to get "BTC priced in a fiat" through this same call.
  fetchPriceSeries(
    ref: TokenRef,
    fromMs: number,
    toMs: number,
    vsCurrency?: string,
  ): Effect.Effect<TokenPricePoint[], UpstreamError>;
}

// Global map face: the whole "on-chain ref to this source's name" set; cron once a day.
export interface TokenRefIndexUpstream extends UpstreamIdentity {
  fetchRefIndex(): Effect.Effect<RefIndexFetch, UpstreamError>;
}

// The full token upstream = the intersection of the three faces. The only implementation is the CoinGecko adapter.
export type TokenUpstream = TokenMetaUpstream & PriceUpstream & TokenRefIndexUpstream;

// Fx face (display currencies): fetched whole, no per-currency lookup (a dozen currencies, one upstream call returns all).
// A separate port, not a face of `TokenUpstream`: rates are unrelated to "which token is this" and may come from another vendor.
export interface FxUpstream extends UpstreamIdentity {
  // Currency code (uppercase) to usdPerUnit; currencies upstream does not know are absent (not an error).
  fetchRates(): Effect.Effect<Map<string, number>, UpstreamError>;

  // BTC's tokenRef in this source: the BTC base of rate derivation (`fetchRates` is BTC-derived; history likewise:
  // `usd_per_unit(code)@day = BTC/USD@day / BTC/code@day`, both legs via `PriceUpstream.fetchPriceSeries(btcRef, …, vsCurrency)`).
  // It is also the key of the BTC/USD history leg in `token_daily_prices`, sharing rows with `tokens.priceSeries`.
  readonly btcRef: TokenRef;

  // Crypto display currency code (BTC, ETH) to that coin's tokenRef in this source, so a crypto
  // display currency converts at the price that values the coin, not at a second quote.
  readonly coinRefs: Readonly<Record<string, TokenRef>>;
}

// Platform face (chain names and logos), an independent port. Only the whole chain table, no per-key lookup (one endpoint returns all).
export interface PlatformUpstream extends UpstreamIdentity {
  // Each chain yields a short slug; one with a numeric chainId also yields `evm:<id>` (both platformKey forms covered).
  fetchChains(): Effect.Effect<PlatformMeta[], UpstreamError>;
}
