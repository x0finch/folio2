import type { Currency } from "@folio/oracle-basic";

// rate = USD price of one unit of the currency (USD is 1); displayed value = usdValue / rate.
export interface PreferCurrency {
  currency: Currency;
  rate: number;
  /** A crypto currency's own token: a holding of it shows its amount, whatever price valued it. */
  coinTokenId?: string;
}

/**
 * The USD value to display for a holding, so that dividing by `rate` gives the amount exactly when the
 * holding is the display currency's own coin (₿1 for 1 BTC, even when a venue valued it at its own price).
 */
export function holdingDisplayUsd(
  pref: PreferCurrency,
  holding: { tokenId?: string | null; amount?: number | null; usdValue: number },
): number {
  return pref.coinTokenId != null && holding.tokenId === pref.coinTokenId && holding.amount != null
    ? holding.amount * pref.rate
    : holding.usdValue;
}
