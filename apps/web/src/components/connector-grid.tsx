import type { ConnectorId } from "@folio/connectors";
import { CONNECTOR_GROUPS } from "@folio/connectors-basic";
import { LogoAvatar, SharedLayoutBg } from "@folio/ui";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { useConnectorLabel } from "@/lib/hooks/use-connector-label";
import { connectorCatalogQuery } from "@/lib/queries/connectors";

// First step of adding an account: a pure-display grid with a single SharedLayoutBg pill morphing
// across all groups. Group headings are non-interactive col-span-full children (pointer-events-none),
// tiles are the cells (inset=0). Logo load failures fall back to initials in LogoAvatar.
export function ConnectorGrid({ onSelect }: { onSelect: (connectorId: ConnectorId) => void }) {
  const { data: catalog } = useQuery(connectorCatalogQuery());
  const t = useTranslations("Connectors");
  const labelOf = useConnectorLabel();
  const entries = Object.entries(catalog ?? {});
  // Catalog order within a group; a connector without a group isn't offered here.
  const groups = (Object.keys(CONNECTOR_GROUPS) as (keyof typeof CONNECTOR_GROUPS)[])
    .map((group) => ({
      heading: t(`group.${group}`),
      connectors: entries.filter(([, entry]) => entry.group === group),
    }))
    .filter((group) => group.connectors.length > 0);
  return (
    <SharedLayoutBg
      className="grid grid-cols-2 gap-2 sm:grid-cols-3"
      inset={0}
      pillClassName="rounded-xl bg-muted"
    >
      {groups.flatMap((group) => [
        // Group heading: full row, outside the pill; no top margin for the first group.
        <div
          key={`group-${group.heading}`}
          className="col-span-full pt-3 text-muted-foreground text-xs first:pt-0 pointer-events-none"
        >
          {group.heading}
        </div>,
        ...group.connectors.map(([id, { logo }]) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelect(id as ConnectorId)}
            className="group w-full rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {/* Padding lives in this inner container so the button itself doesn't clip the pill. */}
            <div className="flex flex-col items-start gap-2 rounded-xl p-3">
              <LogoAvatar src={logo} fallback={labelOf(id)} size="sm" alt="" />
              <span className="font-medium text-sm">{labelOf(id)}</span>
            </div>
          </button>
        )),
      ])}
    </SharedLayoutBg>
  );
}
