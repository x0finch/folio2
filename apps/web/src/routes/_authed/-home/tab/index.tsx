import { Skeleton } from "@folio/ui";
import { SegmentedControl } from "glisse";
import { useTranslations } from "use-intl";
import { QueryBoundary } from "@/components/query-boundary";
import { Sensitive } from "@/components/sensitive";
import { useConnectorLabel } from "@/lib/hooks/use-connector-label";
import { useDisplayValue } from "@/lib/hooks/use-display-value";
import { useHomeTabStrip } from "@/lib/hooks/use-home-tab-strip";
import { usePortfolio } from "@/lib/hooks/use-portfolio";
import { type PinScopeKey, portfolioKeys } from "@/lib/queries/keys";
import { usePortfolioOverview } from "@/lib/queries/portfolio-overview-compose";
import { derive } from "@/routes/_authed/-home/holdings";
import { type KindTab, kindTabsOf, pinScopeOf } from "@/routes/_authed/-home/home-tabs";
import { AddPinButton } from "./pin";
import { PinTargetMark } from "./pin-target-mark";
import { useHomeTabSelection } from "./selection";

function TabTotalSkeleton() {
  return <Skeleton className="inline-block h-4 w-24 rounded-full" />;
}

export function TabStripIsland() {
  const t = useTranslations("Overview");
  const { selectedId } = usePortfolio();
  const strip = useHomeTabStrip(selectedId);
  const { pins } = strip;
  const { selectTab, shownActive } = useHomeTabSelection(pins);
  const labelOf = useConnectorLabel();
  const kindTabs = kindTabsOf(strip.hasPerps, strip.hasDefi);
  const isPinView = pins.some((p) => p.id === shownActive);
  const activeKind: KindTab = kindTabs.includes(shownActive as KindTab)
    ? (shownActive as KindTab)
    : "tokens";
  const activeValue = isPinView ? shownActive : activeKind;
  const kindLabel: Record<KindTab, string> = {
    tokens: t("tokensTab"),
    perps: t("perpsTab"),
    defi: t("defiTab"),
  };
  const items = [
    ...kindTabs.map((k) => ({ value: k, label: kindLabel[k] })),
    ...pins.map((p) => ({
      value: p.id,
      label: (
        <PinTargetMark
          kind={p.kind}
          name={p.kind === "connector" && p.connectorId ? labelOf(p.connectorId) : p.name}
          logo={p.logo}
          className="max-w-40"
        />
      ),
    })),
  ];

  return (
    <div className="group/tabs flex items-center gap-4">
      {/* Glisse's SegmentedControl replaces beUI Tabs; pin management (repoint / unpin) has no slot here yet. */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <SegmentedControl
          aria-label={t("tokensTab")}
          items={items}
          value={activeValue}
          onValueChange={selectTab}
        />
        <AddPinButton />
      </div>
      <TabTotal />
    </div>
  );
}

function TabTotal() {
  const { selectedId } = usePortfolio();
  const strip = useHomeTabStrip(selectedId);
  const { shownActive } = useHomeTabSelection(strip.pins);
  const kindTabs = kindTabsOf(strip.hasPerps, strip.hasDefi);
  const activePin = strip.pins.find((p) => p.id === shownActive) ?? null;
  const pinScope = activePin ? pinScopeOf(activePin) : undefined;
  const activeKind: KindTab = kindTabs.includes(shownActive as KindTab)
    ? (shownActive as KindTab)
    : "tokens";

  return (
    // min-w-24 matches TabTotalSkeleton so the strip doesn't widen when the total swaps for a placeholder (clipped tabs would flash).
    <span className="inline-flex min-w-24 shrink-0 justify-end text-muted-foreground text-sm tabular-nums">
      {/* Pin view: show the total only once the filtered data arrives, never the unfiltered one.
          useSuspenseQuery can't be conditional, so the pin-only query is expressed by not mounting
          this component outside pin view. Total and list share a queryKey, so one request. */}
      {activePin && pinScope ? (
        <QueryBoundary
          key={activePin.id}
          resetKey={JSON.stringify(portfolioKeys.overviewCompose(selectedId, pinScope))}
          pending={<TabTotalSkeleton />}
          failed="—"
        >
          <PinTotal portfolioId={selectedId} pin={pinScope} />
        </QueryBoundary>
      ) : (
        <QueryBoundary
          resetKey={JSON.stringify(portfolioKeys.overviewCompose(selectedId))}
          pending={<TabTotalSkeleton />}
          failed="—"
        >
          <KindTotal portfolioId={selectedId} kind={activeKind} />
        </QueryBoundary>
      )}
    </span>
  );
}

function KindTotal({ portfolioId, kind }: { portfolioId: string; kind: KindTab }) {
  const usd = useDisplayValue();
  const data = usePortfolioOverview(portfolioId);
  const parts = derive(data.sections);
  const viewSubtotal =
    kind === "perps"
      ? parts.perpEquitySubtotal
      : kind === "defi"
        ? data.defiSubtotal
        : data.holdingsSubtotal;
  return <Sensitive>{usd(viewSubtotal)}</Sensitive>;
}

// Top-right total of a custom tab; same queryKey as the list below, so one request.
function PinTotal({ portfolioId, pin }: { portfolioId: string; pin: PinScopeKey }) {
  const usd = useDisplayValue();
  const data = usePortfolioOverview(portfolioId, pin);
  return <Sensitive>{usd(data.totalUsd)}</Sensitive>;
}
