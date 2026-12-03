import { Tabs, TabsList, TabsTrigger } from "@folio/ui";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { type HistoryRange, rangeSince } from "@/lib/core/history-range";

export type { HistoryRange as Range } from "@/lib/core/history-range";

const RANGES: HistoryRange[] = ["7d", "30d", "1y", "all"];

export function RangeTabs({
  value,
  onChange,
}: {
  value: HistoryRange;
  onChange: (r: HistoryRange) => void;
}) {
  const t = useTranslations("Overview");
  return (
    <Tabs value={value} onValueChange={(v) => onChange(v as HistoryRange)} variant="pill">
      <TabsList className="gap-1 bg-transparent p-0 leading-none">
        {RANGES.map((r) => (
          <TabsTrigger key={r} value={r} className="px-2 py-1 font-mono text-xs leading-none">
            {r === "all" ? t("rangeAll") : r.toUpperCase()}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/**
 * A drawer's chosen window. The clock is read when the range is chosen, not on each render: a
 * start that moved every render shifted every slot of the chart's time grid, so a scrubbed point
 * was new on each render and reporting it rendered again, without end. `anchor` (an archive's
 * seal time) ends the window instead of now.
 */
export function useRangeWindow(anchor?: number | null) {
  const [chosen, setChosen] = useState(() => ({ range: "30d" as HistoryRange, at: Date.now() }));
  return {
    range: chosen.range,
    since: rangeSince(chosen.range, anchor ?? chosen.at),
    setRange: (range: HistoryRange) => setChosen({ range, at: Date.now() }),
  };
}
