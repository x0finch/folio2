import { Oracle } from "@folio/oracle";
import { Effect } from "effect";
import { z } from "zod";
import type { PreferCurrency } from "@/lib/core/prefer-currency";
import { serverFn } from "@/lib/server/server-fn";
import { resolveCurrency } from "./currency-detect";
import { displayCurrencyRate } from "./fx";

// The browser picks the display currency (localStorage); the server only supplies its USD rate, so the code
// is a parameter. Rate lookup (USD / cache, no network) is `displayCurrencyRate`. If no rate is available the whole
// result falls back to USD: showing EUR with a rate of 1 is worse. requireAuth is applied in index (rates are per-user).
export const CurrencyPreferenceInput = z.object({ code: z.string() });

export const handleGetCurrencyPreference = serverFn("getCurrencyPreference")(function* (
  data: z.infer<typeof CurrencyPreferenceInput>,
) {
  const currency = resolveCurrency(data.code);
  const { usdPerUnit, coinTokenId } = yield* displayCurrencyRate(currency.code);
  const preference: PreferCurrency =
    usdPerUnit == null
      ? { currency: resolveCurrency("USD"), rate: 1 }
      : { currency, rate: usdPerUnit, ...(coinTokenId ? { coinTokenId } : {}) };
  return preference;
});

// Choosing a currency whose rate this user has never fetched: fetch the rates now (one upstream
// call, skipped while they are fresh) so the choice applies at once instead of after the next
// hourly fx job. Still USD when the upstream has no rate for it or is down.
export const handleFetchCurrencyPreference = serverFn("fetchCurrencyPreference")(function* (
  data: z.infer<typeof CurrencyPreferenceInput>,
) {
  const { code } = resolveCurrency(data.code);
  if (code !== "USD") yield* Effect.flatMap(Oracle, (o) => o.fx.warm([code]));
  return yield* handleGetCurrencyPreference({ code });
});
