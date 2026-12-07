import { cn, Skeleton } from "@folio/ui";
import { GlassCard } from "@folio/ui/liquid-glass/glass-card";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { AmountTicker } from "@/components/amount-ticker";
import { Sensitive } from "@/components/sensitive";
import { signedPct, signedUsd } from "@/lib/core/format-number";
import { downsampleSeries, type HistoryPoint } from "@/lib/core/history";
import type { Gain } from "@/lib/core/portfolio";
import { useChartScrub } from "@/lib/hooks/use-chart-scrub";
import { useDisplayValue } from "@/lib/hooks/use-display-value";
import { NO_VALUE } from "@/routes/_authed/-home/holdings/value-delta";
import { deriveHeroMetrics, type HeroMetrics, type HoldingLike } from "./hero-stats";
import { Stat } from "./stat";
import { TREND_BAND, TrendPanel } from "./trend-panel";

const DAY_MS = 86_400_000;
const HERO_WINDOW_DAYS = 30;
const HERO_COMPACT_MIN = 1_000_000;
const GAIN_BADGE =
  "inline-flex shrink-0 items-center whitespace-pre font-mono text-base tabular-nums";
// Text only: functional colours never fill an area (DESIGN.md).
const GAIN_TONE = {
  flat: "text-muted-foreground",
  pos: "text-pos",
  neg: "text-neg",
} as const;

function gainTone(amount: number) {
  if (amount > 0) return GAIN_TONE.pos;
  if (amount < 0) return GAIN_TONE.neg;
  return GAIN_TONE.flat;
}

// Narrow screens (< sm=640) default to compact amounts; the user's click then takes over via compactOverride.
function useIsNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

// 24h PnL pill at the top right of the number; it arrives with the overview, so only two states: a
// value or `—`, which says why as the sheets' does.
function GainBadge({ gain, compact = false }: { gain: Gain | null; compact?: boolean }) {
  const t = useTranslations("Overview");
  const usd = useDisplayValue();
  if (gain == null) {
    return (
      <>
        <span className={cn(GAIN_BADGE, GAIN_TONE.flat)}>{NO_VALUE}</span>
        <span className="text-muted-foreground text-xs sm:text-right">{t("no24hBaseline")}</span>
      </>
    );
  }
  return (
    <span className={cn(GAIN_BADGE, gainTone(gain.amount))}>
      {/* Masks the PnL amount, keeps the percentage. */}
      <Sensitive>{signedUsd((n) => usd(n, { compact }), gain.amount)}</Sensitive>
      {gain.pct != null && ` (${signedPct(gain.pct, 2)})`}
    </span>
  );
}

// Net-worth hero: the number with its 24h change on the trailing edge, three metric cards, then
// the trend chart in its own band below them.
export function PortfolioHero({
  series,
  totalUsd,
  gain24h,
  holdings,
  loading = false,
  syncing = false,
}: {
  series: HistoryPoint[];
  totalUsd: number;
  // Portfolio 24h PnL (two-ended subtraction) arrives with the overview; deliberately not measured
  // off the curve, which plots net worth including deposits. `null` = not computable.
  gain24h: Gain | null;
  holdings: readonly HoldingLike[];
  /** Curve still loading: numbers render, the curve shows TrendPanel's loading state. */
  loading?: boolean;
  /** First sync (accounts but no snapshot): skeleton number and "syncing" title instead of $0. */
  syncing?: boolean;
}) {
  const t = useTranslations("Overview");
  const usd = useDisplayValue();
  // Scrub readout: which point and how it's labelled live in this hook.
  const scrub = useChartScrub();

  // Clip to the last 30 days (relative to the latest snapshot, not the client clock) and
  // downsample adaptively; same-day manual syncs collapse to the bucket's last point.
  const lastT = series.length > 0 ? series[series.length - 1].t : 0;
  const chartSeries = downsampleSeries(
    series.filter((p) => p.t >= lastT - HERO_WINDOW_DAYS * DAY_MS),
  );
  const hasHistory = chartSeries.length >= 2;
  // "Nothing yet" is the only case that draws the zero baseline. Keyed on holdings, not on
  // `totalUsd > 0`: a negative net worth (perp blown through) would otherwise sit on a $0 line.
  const nothingYet = holdings.length === 0 && totalUsd === 0;

  // best/worst pick by PnL amount, hence these metrics.
  const metrics = deriveHeroMetrics(holdings, totalUsd);
  const spanDays = hasHistory
    ? Math.round((chartSeries[chartSeries.length - 1].t - chartSeries[0].t) / DAY_MS)
    : 0;

  // The big number shows the scrubbed point or the live value.
  const shownUsd = scrub.point ? scrub.point.total : totalUsd;

  // Compact: default on for narrow, off for desktop; a click overrides. Only abbreviates at
  // >= HERO_COMPACT_MIN. Shared by the total and the badge.
  const isNarrow = useIsNarrow();
  const [compactOverride, setCompactOverride] = useState<boolean | null>(null);
  const showCompact = (compactOverride ?? isNarrow) && shownUsd >= HERO_COMPACT_MIN;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="flex flex-col gap-1">
          {/* While scrubbing the caption names that moment, since the big number is the scrubbed value;
              the line keeps its height so the number doesn't jump when it appears. */}
          <p className="h-4 font-mono text-muted-foreground text-xs tabular-nums">
            {scrub.label ?? (syncing ? t("firstSyncing") : null)}
          </p>
          {/* select-text: the total is the number most worth copying. Clicking it toggles compact. */}
          <button
            type="button"
            onClick={() => setCompactOverride((v) => !(v ?? isNarrow))}
            aria-label={showCompact ? t("showFullAmount") : t("showCompactAmount")}
            className="flex w-fit cursor-pointer select-text items-baseline text-left transition-opacity hover:opacity-85"
          >
            {syncing ? (
              <Skeleton className="h-11 w-52 rounded-lg sm:h-14 sm:w-64" />
            ) : (
              <AmountTicker
                value={shownUsd}
                scrubbing={scrub.point != null}
                compact={showCompact}
                className="font-mono font-normal text-4xl tracking-tighter sm:text-5xl"
                fractionClassName="font-mono font-normal text-2xl text-muted-foreground/70 sm:text-3xl"
              />
            )}
          </button>
        </div>
        {/* 24h change on the trailing edge; hidden while scrubbing, as it is today's change beside a historical value. */}
        <div
          className={cn(
            "flex flex-col items-start gap-1 transition-opacity sm:items-end sm:pt-5",
            scrub.point && "pointer-events-none opacity-0",
          )}
        >
          <GainBadge gain={gain24h} compact={showCompact} />
          {gain24h?.coveredUsd == null ? null : (
            <p className="text-muted-foreground text-xs sm:text-right">
              {t.rich("gainCovers", {
                amount: () => <Sensitive>{usd(gain24h.coveredUsd ?? 0)}</Sensitive>,
              })}
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard label={t("bestToday")} mover={metrics.best} />
        <StatCard label={t("worstToday")} mover={metrics.worst} />
        <GlassCard className="rounded-2xl px-3.5 py-2.5">
          <Stat
            label={t("stableShare")}
            value={
              metrics.stableShare == null ? NO_VALUE : `${(metrics.stableShare * 100).toFixed(1)}%`
            }
          />
        </GlassCard>
      </div>

      <div className="flex flex-col gap-2">
        {/* TrendPanel decides all four states; the band is kept while it loads so nothing moves. */}
        <div className={cn(TREND_BAND, "overflow-hidden")}>
          <TrendPanel
            series={chartSeries}
            loading={loading}
            decorate={nothingYet}
            onActive={scrub.onActive}
          />
        </div>
        {spanDays >= 1 && (
          <p className="text-right text-muted-foreground text-xs">
            {t("lastNDays", { n: spanDays })}
          </p>
        )}
      </div>
    </div>
  );
}

// Best / worst position by 24h PnL amount: its symbol, then its move as a percentage (the amount
// when there is no percentage, masked like every amount).
function StatCard({ label, mover }: { label: string; mover: HeroMetrics["best"] }) {
  const usd = useDisplayValue();
  return (
    <GlassCard className="rounded-2xl px-3.5 py-2.5">
      <Stat
        label={label}
        value={
          mover ? (
            <span className="flex items-baseline gap-1.5">
              <span className="font-sans font-medium">{mover.symbol}</span>
              <span className={cn("font-normal text-xs", gainTone(mover.amount))}>
                {mover.pct == null ? (
                  <Sensitive>{signedUsd(usd, mover.amount)}</Sensitive>
                ) : (
                  signedPct(mover.pct)
                )}
              </span>
            </span>
          ) : (
            NO_VALUE
          )
        }
      />
    </GlassCard>
  );
}
