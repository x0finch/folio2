import { useLocale } from "use-intl";
import { formatMoney } from "@/lib/core/format-number";
import { useBalancePrivacy } from "./use-balance-privacy";
import { usePreferCurrency } from "./use-prefer-currency";

// Money only: currency conversion must not apply to token amounts (use formatNumber for those).
export function useDisplayValue(): (value: number, opts?: { compact?: boolean }) => string {
  const { currency, rate } = usePreferCurrency();
  const locale = useLocale();
  return (value: number, opts?: { compact?: boolean }) =>
    formatMoney(value, { rate, locale, currency, compact: opts?.compact });
}

// Everything that changes how an amount reads. Animated readouts (chart ticks, rolling digits) are
// keyed on it: a change that lands while their page is hidden under <Activity> would otherwise leave
// the exiting glyphs of the old formatting on screen for good.
export function useFormattingKey(): string {
  const { currency } = usePreferCurrency();
  const locale = useLocale();
  const { hidden } = useBalancePrivacy();
  return `${locale}:${currency.code}:${hidden}`;
}
