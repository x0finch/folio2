import {
  DonutChart,
  DonutChartCenter,
  DonutChartLegend,
  DonutChartPlot,
  type DonutSegment,
} from "@folio/ui";
import { useLocale, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { formatMoney } from "@/lib/core/format-number";
import { roundShares } from "@/lib/core/shares";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { useFormattingKey } from "@/lib/hooks/use-display-value";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import { type AllocSlice, OTHERS_KEY } from "./allocation";

const COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];
const HIDDEN_VALUE = "•••";
// Below a cent the gap is float noise, not a DeFi or perp position.
const EXCLUDED_MIN_USD = 0.005;

export function AllocationPie({
  slices,
  excludedUsd = 0,
  unpricedCount = 0,
}: {
  slices: AllocSlice[];
  /** Net worth not in the slices (DeFi, perp equity), stated under the chart. */
  excludedUsd?: number;
  /** Holdings with no price: they have no share to draw, so they are only counted. */
  unpricedCount?: number;
}) {
  const t = useTranslations("Insights");
  const { currency, rate } = usePreferCurrency();
  const locale = useLocale();
  const { hidden } = useBalancePrivacy();
  const formattingKey = useFormattingKey();
  const usd = (n: number) => formatMoney(n, { rate, locale, currency });
  // The centre has the ring's hole, not a row: a full "US$7,241,272.88" ran over the ring.
  const centre = (n: number) => formatMoney(n, { rate, locale, currency, compact: true });

  // The ring leaves out empty slices, so an all-zero set has nothing to draw either.
  const unpricedNote =
    unpricedCount > 0 ? (
      <p className="mt-6 text-muted-foreground text-sm">
        {t("allocationUnpriced", { count: unpricedCount })}
      </p>
    ) : null;
  if (slices.every((s) => s.value <= 0)) {
    return (
      <div>
        <p className="text-muted-foreground text-sm">{t("noData")}</p>
        {unpricedNote}
      </div>
    );
  }

  // The legend shows the set together, so its percents must add to 100.
  const pcts = roundShares(slices.map((s) => s.value));
  // A slice that rounds to 0% is still there: "0%" beside a real amount reads as nothing.
  const shareOf = new Map(
    slices.map((s, i) => [s.key, pcts[i] === 0 && s.value > 0 ? "<1" : String(pcts[i])]),
  );
  const segments: DonutSegment[] = slices.map((s, i) => ({
    id: s.key,
    name: s.key === OTHERS_KEY ? t("others") : s.label,
    color: COLORS[i % COLORS.length],
    value: s.value,
  }));

  return (
    // Amounts are hidden under balance privacy; shares stay.
    <DonutChart
      key={formattingKey}
      segments={segments}
      formatValue={hidden ? () => HIDDEN_VALUE : centre}
    >
      {/* minmax(0, …) on both tracks: a long legend name must truncate, not widen the page. */}
      <div className="grid grid-cols-[minmax(0,1fr)] items-center gap-12 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <DonutChartPlot>
          {/* `formatValue` covers what a screen reader hears; on screen the amount goes through
              <Sensitive> like every other one. */}
          <DonutChartCenter
            totalLabel={t("allocationTotal")}
            className={hidden ? "pointer-events-auto" : undefined}
          >
            {hidden
              ? (segment, total) => (
                  <>
                    <p className="font-medium text-2xl tracking-tight">
                      <Sensitive>{centre(segment?.value ?? total)}</Sensitive>
                    </p>
                    <p className="mt-1 truncate text-muted-foreground text-xs">
                      {segment
                        ? `${segment.name} · ${shareOf.get(segment.id)}%`
                        : t("allocationTotal")}
                    </p>
                  </>
                )
              : undefined}
          </DonutChartCenter>
        </DonutChartPlot>
        <DonutChartLegend
          className="min-w-0"
          renderValue={(segment) => (
            <span className="flex items-baseline gap-4">
              <span className="text-muted-foreground text-xs">{shareOf.get(segment.id)}%</span>
              <span className="min-w-24 whitespace-nowrap text-right font-medium text-sm">
                <Sensitive>{usd(segment.value)}</Sensitive>
              </span>
            </span>
          )}
        />
      </div>
      {Math.abs(excludedUsd) >= EXCLUDED_MIN_USD && (
        <p className="mt-6 text-muted-foreground text-sm">
          {t("allocationExcludes")} <Sensitive>{usd(excludedUsd)}</Sensitive>
        </p>
      )}
      {unpricedNote}
    </DonutChart>
  );
}
