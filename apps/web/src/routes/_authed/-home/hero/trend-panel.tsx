import { Sparkline, useHoverCapable, XYInspector } from "@folio/ui";
import { useEffect, useRef, useState } from "react";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { type HistoryPoint, onTimeGrid } from "@/lib/core/history";
import { inEarlierYear } from "@/lib/core/history-range";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { useDisplayValue } from "@/lib/hooks/use-display-value";

// The curve's height in px; `TREND_BAND` reserves the same height in the page's flow.
const TREND_HEIGHT = 128;
// Samples are re-read on an even time grid of this many slots, so the curve keeps time.
const TIME_SLOTS = 120;
// The full band height stands for at least this share of the value: the sparkline fits its data
// tightly, so $29,709 → $30,146 would otherwise climb the whole band like a doubling.
const MIN_SPAN_SHARE = 0.1;
const MIN_CURVE_HEIGHT = 8;
const MINUTE_MS = 60_000;

/**
 * The box a trend is drawn in, below the figures it explains: nothing else is laid over it.
 * shrink-0: in a drawer's flex column a long list below would otherwise squeeze it to a sliver.
 */
export const TREND_BAND = "relative h-32 shrink-0";
// Sparkline insets its line by this much on each side; the scrub cursor has to match it.
const SPARKLINE_PAD_PX = 3;
const HIDDEN_VALUE = "•••";

// Empty state when the curve can't be drawn. A flat line would claim "unchanged" when there is
// only one observation (same rule as 24h PnL showing `—`, not 0); blank space reads as broken. A
// new account's first sync lands here.
function TrendEmpty({
  waitingFor = "trendNeedsSecondSync",
}: {
  waitingFor?: "trendNeedsSecondSync" | "trendNeedsLongerHistory";
}) {
  const t = useTranslations("Overview");
  // Bottom-left, where a curve would start.
  return (
    <div className="absolute inset-0 flex items-end pb-2">
      <p className="text-muted-foreground text-xs">{t(waitingFor)}</p>
    </div>
  );
}

const HOUR_MS = 3_600_000;

type Slot = { t: number; total: number | null };

const minuteOf = (p: HistoryPoint | null) => (p == null ? null : Math.floor(p.t / MINUTE_MS));

// The window on an even time grid: slots before the first sample stay empty, so two samples from
// the last two days sit at the right end of a 30-day window instead of spanning it.
function timeSlots(series: readonly HistoryPoint[], since: number | undefined): Slot[] {
  const first = series[0];
  const start = since != null && since < first.t ? since : first.t;
  const grid = onTimeGrid([{ t: start, total: first.total }, ...series], TIME_SLOTS);
  return grid.map((p) => (p.t < first.t ? { t: p.t, total: null } : p));
}

// Height of the curve within the band: a move smaller than MIN_SPAN_SHARE of the value is drawn
// that much shorter, from the bottom up. A flat series keeps the full band (drawn mid-height).
function curveHeight(values: readonly number[]): number {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const floor = MIN_SPAN_SHARE * Math.max(Math.abs(lo), Math.abs(hi));
  if (hi === lo || hi - lo >= floor) return TREND_HEIGHT;
  return Math.max(MIN_CURVE_HEIGHT, Math.round((TREND_HEIGHT * (hi - lo)) / floor));
}

// The curve is beUI's Sparkline; beUI's XYInspector on top turns hover, drag and arrow keys into a
// sample index. No readout bubble: the caller swaps its big number for the reported point.
function ValueTrend({
  series,
  since,
  onActive,
}: {
  series: readonly HistoryPoint[];
  since?: number;
  onActive?: (point: HistoryPoint | null) => void;
}) {
  const t = useTranslations("Overview");
  const format = useFormatter();
  const now = useNow().getTime();
  const usd = useDisplayValue();
  const { hidden } = useBalancePrivacy();
  // The accessible name and the slider's value text carry amounts too.
  const readout = (value: number) => (hidden ? HIDDEN_VALUE : usd(value));
  const canHover = useHoverCapable();
  const [index, setIndex] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  // The inspector opens on focus, and a sheet moves focus to its first control when it opens:
  // without a pointer or key on the chart itself that would open the sheet mid-scrub.
  const engaged = useRef(false);
  const engage = () => {
    engaged.current = true;
  };
  const slots = timeSlots(series, since);
  // A sample inspected before the window changed may no longer exist.
  const active = open && index !== null && index < slots.length ? index : null;
  const slot = active === null ? null : slots[active];
  const point = slot?.total == null ? null : { t: slot.t, total: slot.total };
  // Callers rebuild the series each render, so the point is compared by value, not identity, and
  // to the readout's minute: a slot that drifted by milliseconds is the point already reported, so
  // reporting it (which re-renders the caller) can never feed itself.
  const reported = useRef<HistoryPoint | null>(null);
  useEffect(() => {
    const last = reported.current;
    if (last?.total === point?.total && minuteOf(last) === minuteOf(point)) return;
    reported.current = point;
    onActive?.(point);
  });
  // Clear on unmount, else the caller's big number sticks on a historical value (switching the
  // window mid-scrub can unmount the chart with too few points, so "leave" never fires).
  useEffect(() => () => onActive?.(null), [onActive]);
  const label = t("portfolioValue");
  const when = (p: Slot) =>
    format.dateTime(new Date(p.t), {
      ...(inEarlierYear(p.t, now) ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
    });
  const values = slots.flatMap((p) => (p.total == null ? [] : [p.total]));
  const height = curveHeight(values);
  return (
    // touch-pan-y: vertical swipes still scroll the page, horizontal ones go to the chart.
    <div
      className="absolute inset-x-0 bottom-0 touch-pan-y"
      style={{ height: TREND_HEIGHT }}
      onPointerEnter={engage}
      onPointerMoveCapture={engage}
      onPointerDownCapture={engage}
      onKeyDownCapture={engage}
    >
      <Sparkline
        className="absolute inset-x-0 bottom-0"
        label={label}
        data={slots.map((p) => p.total)}
        variant="area"
        color="var(--chart-1)"
        height={height}
        formatValue={readout}
      />
      {active !== null && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-px bg-border-2"
          style={{
            left: `calc(${SPARKLINE_PAD_PX}px + (100% - ${2 * SPARKLINE_PAD_PX}px) * ${active / (slots.length - 1)})`,
          }}
        />
      )}
      {onActive && (
        <XYInspector
          count={slots.length}
          activeIndex={active ?? -1}
          onActive={setIndex}
          label={label}
          valueText={(i) => {
            const total = slots[i].total;
            return total == null ? when(slots[i]) : `${when(slots[i])}: ${readout(total)}`;
          }}
          mode="point"
          open={open}
          setOpen={(next) => setOpen(next && engaged.current)}
          canHover={canHover}
          className="inset-0 size-full"
        />
      )}
    </div>
  );
}

// "Nothing yet": a flat line at the zero the hero shows, as the chart's resting baseline. Any shape
// would be a trend the user never had. Only with no holdings and a zero total (the caller's
// `decorate`); next to a real number TrendEmpty explains instead.
const NOTHING_YET = [0, 0];
// Sparkline centres a flat series vertically; a band this low puts it on the bottom edge.
const BASELINE_HEIGHT = 8;

// Value trend shared by the hero and both drawers, drawn inside a `TREND_BAND`, with every state
// decided here so each surface applies the same thresholds.
export function TrendPanel({
  series,
  since,
  loading = false,
  decorate = false,
  onActive,
}: {
  series: readonly HistoryPoint[];
  /** Start of the window shown: samples are placed in time within it. */
  since?: number;
  /** Still loading: render nothing, else the empty copy would flash before the chart covers it. */
  loading?: boolean;
  /** "Nothing yet": draw a flat baseline instead of explaining. Only allowed when no real number
   * on screen could contradict it (hero: no holdings and zero total); the caller decides. */
  decorate?: boolean;
  /** Scrub/hover readout: reports the current point so the caller can replace the big number. */
  onActive?: (point: HistoryPoint | null) => void;
}) {
  const t = useTranslations("Overview");
  if (loading) return null;
  // One point can't make a line, nor can samples that all land in one slot of the window (a first
  // day in a 30-day window would be a lone dot at the right edge); the threshold lives only here.
  if (series.length >= 2) {
    const drawn = timeSlots(series, since).filter((p) => p.total != null).length;
    if (drawn >= 2) return <ValueTrend series={series} since={since} onActive={onActive} />;
    const hours = new Set(series.map((p) => Math.floor(p.t / HOUR_MS))).size;
    return <TrendEmpty waitingFor={hours >= 2 ? "trendNeedsLongerHistory" : undefined} />;
  }
  if (decorate) {
    return (
      <Sparkline
        className="pointer-events-none absolute inset-x-0 bottom-0 text-muted-foreground"
        aria-hidden
        label={t("portfolioValue")}
        data={NOTHING_YET}
        variant="line"
        height={BASELINE_HEIGHT}
      />
    );
  }
  return <TrendEmpty />;
}
