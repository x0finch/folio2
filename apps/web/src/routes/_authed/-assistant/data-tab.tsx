import { cn, Skeleton, Sparkline, toast, useHoverCapable } from "@folio/ui";
import { ChevronDown, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type SeriesItem, seriesPointsQuery, seriesQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteSeries } from "@/lib/server/assistant";
import { isMoneyUnit } from "./data-view";
import { FilesSection, SkillsSection } from "./files-section";
import { ICON_BUTTON } from "./sheet-styles";

// What the assistant keeps besides its memory and skills: the numbers it tracks over time (what each is, its
// latest reading and trend, every reading with where it was read) and its files. The owner can
// delete either; the next run is told and does not make it again unasked.

const DATE_TIME = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
const POINTS_SKELETON_ROWS = 3;

type Point = NonNullable<SeriesItem["last"]>;

/** The source most readings name: only the readings taken some other way say where. */
const usualSource = (points: ReadonlyArray<{ source: string | null }>): string | null => {
  const counts = new Map<string | null, number>();
  for (const { source } of points) counts.set(source, (counts.get(source) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

export function DataTab() {
  return (
    <div className="flex flex-col gap-6 pt-4">
      <SkillsSection />
      <SeriesSection />
      <FilesSection />
    </div>
  );
}

function SeriesSection() {
  const t = useTranslations("Assistant");
  const { data: kept } = useSuspenseQuery(seriesQuery());
  const [open, setOpen] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const remove = useMutation({
    mutationFn: (name: string) => deleteSeries({ data: { name } }),
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });

  return (
    <section className="flex flex-col" aria-label={t("seriesTitle")}>
      <h3 className="font-medium text-muted-foreground text-xs">{t("seriesTitle")}</h3>
      {kept.length === 0 ? (
        <p className="py-6 text-center text-muted-foreground text-sm">{t("dataEmpty")}</p>
      ) : (
        <ul className="flex flex-col">
          {kept.map((series) => (
            <SeriesRow
              key={series.name}
              series={series}
              open={open === series.name}
              onToggle={() => setOpen(open === series.name ? null : series.name)}
              onDelete={() => remove.mutate(series.name)}
              busy={remove.isPending && remove.variables === series.name}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function SeriesRow({
  series,
  open,
  onToggle,
  onDelete,
  busy,
}: {
  series: SeriesItem;
  open: boolean;
  onToggle: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const hoverCapable = useHoverCapable();
  // Only an amount of money is the owner's to hide; an index or a share is not.
  const hidden = useBalancePrivacy().hidden && isMoneyUnit(series.unit);
  const valueText = (amount: number) =>
    `${format.number(amount, { maximumFractionDigits: 4 })} ${series.unit}`;
  const value = (amount: number): ReactNode =>
    hidden ? <Sensitive>{valueText(amount)}</Sensitive> : valueText(amount);
  const latestText = (point: Point) =>
    t("dataLatest", { value: valueText(point.value), date: format.dateTime(point.at, DATE_TIME) });
  const latest = (point: Point): ReactNode =>
    hidden ? <Sensitive>{latestText(point)}</Sensitive> : latestText(point);
  return (
    <li className="group flex flex-col gap-3 py-3" data-series={series.name}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="whitespace-pre-wrap break-words font-medium text-sm">
            {series.description || series.name}
          </p>
          {series.description ? (
            <p className="mt-1 break-words font-mono text-muted-foreground text-xs">
              {series.name}
            </p>
          ) : null}
          <p className="mt-1 text-muted-foreground text-xs">
            {t("dataPoints", { count: series.points })}
            {series.last === null ? null : (
              <>
                {" · "}
                {latest(series.last)}
              </>
            )}
          </p>
        </div>
        {/* Its accessible name reads out the first and last values. */}
        {series.recent.length > 1 && !hidden ? (
          <Sparkline
            data={series.recent.map((point) => point.value)}
            label={t("dataTrend", { name: series.name })}
            className="w-24 shrink-0 text-muted-foreground"
          />
        ) : null}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={t("deleteData", { name: series.name })}
            onClick={onDelete}
            disabled={busy}
            className={cn(
              ICON_BUTTON,
              "transition-opacity",
              hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
            )}
          >
            <Trash2 />
          </button>
          <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? "dataHidePoints" : "dataShowPoints", { name: series.name })}
            onClick={onToggle}
            className={ICON_BUTTON}
          >
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
          </button>
        </div>
      </div>
      {open ? <SeriesPoints series={series} value={value} /> : null}
    </li>
  );
}

function SeriesPoints({
  series,
  value,
}: {
  series: SeriesItem;
  value: (amount: number) => ReactNode;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const { data: points } = useQuery(seriesPointsQuery(series.name));
  const usual = points === undefined ? null : usualSource(points);
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-muted/40 p-3">
      <p className="text-muted-foreground text-xs">{t("dataSource", { source: series.source })}</p>
      {points === undefined ? (
        Array.from({ length: POINTS_SKELETON_ROWS }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
          <Skeleton key={i} className="h-4 w-full" />
        ))
      ) : (
        <ul className="flex max-h-64 flex-col overflow-y-auto">
          {points.map((point) => (
            <li key={point.at} className="flex items-baseline gap-3 py-1 text-sm">
              <span className="w-32 shrink-0 text-muted-foreground text-xs tabular-nums">
                {format.dateTime(point.at, DATE_TIME)}
              </span>
              <span className="shrink-0 tabular-nums">{value(point.value)}</span>
              {point.source === null || point.source === usual ? null : (
                <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
                  {point.source}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
