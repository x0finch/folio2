import { LineChart, LineChartPlot, LineChartTooltip } from "@folio/ui";
import { useFormatter, useLocale, useNow, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { formatMoney, toDisplayAmount } from "@/lib/core/format-number";
import { type HistoryPoint, onTimeGrid } from "@/lib/core/history";
import { inEarlierYear } from "@/lib/core/history-range";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { useFormattingKey } from "@/lib/hooks/use-display-value";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";

// Under this span, minutes alone would merge most of the curve into a couple of points.
const SECONDS_SPAN_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
const HIDDEN_VALUE = "•••";

export function PortfolioChart({ series }: { series: HistoryPoint[] }) {
  const t = useTranslations("Overview");
  const ti = useTranslations("Insights");
  const format = useFormatter();
  const now = useNow().getTime();
  const { currency, rate } = usePreferCurrency();
  const locale = useLocale();
  const { hidden } = useBalancePrivacy();
  const formattingKey = useFormattingKey();

  // Values are converted before they reach the chart, so its "nice" ticks are round in the
  // display currency rather than round dollars printed in another currency.
  const axisMoney = (n: number) => formatMoney(n, { locale, currency, compact: true });
  const fullMoney = (n: number) => formatMoney(n, { locale, currency });

  const grid = onTimeGrid(series);
  const spanMs = grid.length > 1 ? grid[grid.length - 1].t - grid[0].t : 0;
  // Labels double as axis ticks, spaced for about 64px each: a day or longer reads by date
  // (one point per day), a shorter span by clock time, which is unique within it. A date that needs
  // its year (past a year, or reaching into last year) goes numeric: "26年3月29日" ran into its
  // neighbour.
  const withYear = spanMs > YEAR_MS || (grid.length > 0 && inEarlierYear(grid[0].t, now));
  const labelOf = (ms: number) =>
    format.dateTime(
      new Date(ms),
      withYear && spanMs >= DAY_MS
        ? { year: "2-digit", month: "numeric", day: "numeric" }
        : spanMs >= DAY_MS
          ? { month: "short", day: "numeric" }
          : {
              hour: "numeric",
              minute: "2-digit",
              ...(spanMs < SECONDS_SPAN_MS ? { second: "2-digit" } : {}),
            },
    );
  // The chart keys samples by label and keeps the first of a repeated one; slots sharing a label
  // keep the later sample instead (a day's close), so the live point is never the one dropped.
  const points: { label: string; total: number }[] = [];
  for (const p of grid) {
    const label = labelOf(p.t);
    const point = { label, total: toDisplayAmount(p.total, rate) };
    if (points.at(-1)?.label === label) points[points.length - 1] = point;
    else points.push(point);
  }
  // Points within one second (accounts synced together) are one moment, not a trend.
  if (points.length < 2) {
    return <p className="text-muted-foreground text-sm">{ti("trendWaiting")}</p>;
  }

  return (
    <LineChart
      key={formattingKey}
      label={t("portfolioValue")}
      variant="area"
      curve="linear"
      categories={points.map((p) => p.label)}
      series={[
        {
          id: "total",
          name: t("portfolioValue"),
          color: "var(--chart-1)",
          values: points.map((p) => p.total),
        },
      ]}
      // The axis scale gives the magnitude away as surely as the readout does.
      formatValue={hidden ? () => HIDDEN_VALUE : fullMoney}
      formatTick={hidden ? () => HIDDEN_VALUE : axisMoney}
    >
      <LineChartPlot />
      {/* `formatValue` covers what a screen reader hears; on screen the amount goes through
          <Sensitive> like every other one. */}
      <LineChartTooltip>
        {hidden
          ? ({ category, rows }) => (
              <span className="block min-w-36">
                <span className="mb-2 block font-medium text-xs">{category}</span>
                {rows.map((row) => (
                  <span key={row.id} className="flex items-center justify-between gap-4 text-xs">
                    <span className="text-muted-foreground">{row.name}</span>
                    {row.value !== null && <Sensitive>{fullMoney(row.value)}</Sensitive>}
                  </span>
                ))}
              </span>
            )
          : undefined}
      </LineChartTooltip>
    </LineChart>
  );
}
