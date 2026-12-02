import type { Currency } from "@folio/oracle-basic";

// rate = USD price of one unit of the currency (USD is 1); displayed value = usdValue / rate.
export interface PreferCurrency {
  currency: Currency;
  rate: number;
}
