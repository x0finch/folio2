import type { ConnectorId } from "@folio/connectors";
import { cn } from "@folio/ui";
import { useConnectorLabel } from "@/lib/hooks/use-connector-label";

export function ConnectorBadge({
  connectorId,
  className,
}: {
  connectorId: ConnectorId;
  className?: string;
}) {
  const labelOf = useConnectorLabel();
  return (
    <span className={cn("text-sm text-muted-foreground", className)}>{labelOf(connectorId)}</span>
  );
}
