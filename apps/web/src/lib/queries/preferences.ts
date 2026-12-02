import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { PreferCurrency } from "@/lib/core/prefer-currency";
import { fetchCurrencyPreference, getCurrencyPreference } from "@/lib/server/preferences";
import { RETRY, STALE_TIME, shouldRetry } from "./constants";
import { preferenceKeys } from "./keys";

// Only the display currency's FX rate: currency code and UI language live in the browser (localStorage). The code is in
// the query key, so a switch changes key and the switcher prefetches the new key before writing the code, avoiding a skeleton.
export const currencyPreferenceQuery = (code: string) =>
  queryOptions({
    queryKey: preferenceKeys.currency(code),
    queryFn: () => getCurrencyPreference({ data: { code } }),
    staleTime: STALE_TIME.settings,
    // The shell can't render without it, so never give up (same as portfolioListQuery).
    retry: (failureCount, error) => shouldRetry(failureCount, error, RETRY.forever),
  });

/**
 * The preference for a currency the user just chose. Reads never go out, so a rate this user has
 * never fetched is fetched here and the cached preference replaced; USD only if none can be had.
 */
export async function loadChosenCurrency(
  queryClient: QueryClient,
  code: string,
): Promise<PreferCurrency> {
  const query = currencyPreferenceQuery(code);
  const cached = await queryClient.ensureQueryData(query);
  if (cached.currency.code === code) return cached;
  const fetched = await fetchCurrencyPreference({ data: { code } });
  queryClient.setQueryData(query.queryKey, fetched);
  return fetched;
}
