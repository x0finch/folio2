import {
  DonutChart,
  DonutChartLegend,
  DonutChartPlot,
  LineChart,
  LineChartPlot,
  LineChartTooltip,
} from "@folio/ui";
import { useFormatter } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import type { ChartSpec } from "@/lib/core/assistant-chart";

const COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

/** Room left above and below the line, as a share of its range. */
const DOMAIN_PAD = 0.1;

// From zero a week of a large number is a flat line; the axis hugs the data so the move shows.
const domainOf = (values: ReadonlyArray<number>): readonly [number, number] => {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = (max - min || Math.abs(max) || 1) * DOMAIN_PAD;
  return [min - pad, max + pad];
};

/** A chart the assistant drew into its answer, with the title it gave it. */
export function AnswerChart({ chart }: { chart: ChartSpec }) {
  const format = useFormatter();
  const unit = chart.unit === undefined ? "" : ` ${chart.unit}`;
  const exact = (value: number) => `${format.number(value, { maximumFractionDigits: 2 })}${unit}`;
  const onAxis = (value: number) =>
    format.number(value, { notation: "compact", maximumFractionDigits: 1 });
  const label = chart.title ?? chart.unit ?? chart.type;
  return (
    // The whole chart is the user's money: hidden with the rest, shown by the same tap.
    <Sensitive className="w-full max-w-xl">
      <figure
        className="flex w-full min-w-0 max-w-xl flex-col gap-3 rounded-3xl border border-border p-4"
        data-slot="answer-chart"
      >
        {chart.title ? (
          <figcaption className="font-medium text-sm">{chart.title}</figcaption>
        ) : null}
        {chart.type === "line" ? (
          <LineChart
            label={label}
            curve="linear"
            domain={domainOf(chart.points.map((point) => point.value))}
            categories={chart.points.map((point) => point.label)}
            series={[
              {
                id: "value",
                name: label,
                color: "var(--chart-1)",
                values: chart.points.map((point) => point.value),
              },
            ]}
            formatValue={exact}
            formatTick={onAxis}
          >
            <LineChartPlot />
            <LineChartTooltip />
          </LineChart>
        ) : (
          <DonutChart
            segments={chart.points.map((point, index) => ({
              id: `${index}:${point.label}`,
              name: point.label,
              color: COLORS[index % COLORS.length] as string,
              value: point.value,
            }))}
            formatValue={exact}
          >
            <div className="grid grid-cols-[minmax(0,1fr)] items-center gap-6 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
              <DonutChartPlot />
              <DonutChartLegend className="min-w-0 list-none pl-0" />
            </div>
          </DonutChart>
        )}
      </figure>
    </Sensitive>
  );
}
