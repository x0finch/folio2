import type { DbRequest } from "@folio/db";
import { Oracle } from "@folio/oracle";
import { Effect, Option } from "effect";

export interface DisplayCurrencyRate {
  /** USD per unit; undefined when no rate is available. */
  readonly usdPerUnit: number | undefined;
  /** For a crypto currency, the token it stands for: its holdings read as their amount. */
  readonly coinTokenId?: string;
}

// USD per unit of the display currency; the only read entry. No network: USD is 1, otherwise any cached rate
// however old (soft expiry). `usdPerUnit` is undefined when unavailable, so the page shows USD instead of failing;
// callers don't need the cause. Rates are refreshed by the hourly `fx` queue job; a user who has never had
// one gets them when choosing a currency (`handleFetchCurrencyPreference`).
// A crypto currency (BTC, ETH) converts at its coin's market price, one price for every holding: an average
// over holdings would mix venue prices and wrapped or staked variants. The fx quote is only the fallback for
// a coin with no cached price.
export const displayCurrencyRate = (
  code: string,
): Effect.Effect<DisplayCurrencyRate, never, Oracle | DbRequest> =>
  code === "USD"
    ? Effect.succeed({ usdPerUnit: 1 })
    : Effect.gen(function* () {
        const { fx, tokens } = yield* Oracle;
        const quote = Option.getOrUndefined(yield* fx.resolve(code));
        const ref = fx.coinRef(code);
        if (Option.isNone(ref)) return { usdPerUnit: quote };
        const coin = [...(yield* tokens.enrichAll()).values()].find((r) => r.ref === ref.value);
        if (!coin) return { usdPerUnit: quote };
        return { usdPerUnit: coin.price?.unitPrice ?? quote, coinTokenId: coin.id };
      });

export const displayRate = (
  code: string,
): Effect.Effect<number | undefined, never, Oracle | DbRequest> =>
  Effect.map(displayCurrencyRate(code), (r) => r.usdPerUnit);
