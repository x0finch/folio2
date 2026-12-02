import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { connectorLabelFallback } from "@/lib/core/logo";
import { connectorCatalogQuery } from "@/lib/queries/connectors";

/**
 * A connector's name in the user's language. Brands and chains keep the catalog's name; generic
 * words ("Manual") have a translation in `Connectors.name`.
 */
export function useConnectorLabel(): (connectorId: string) => string {
  const { data: catalog } = useQuery(connectorCatalogQuery());
  const t = useTranslations("Connectors");
  return (connectorId) => {
    const key = `name.${connectorId}` as Parameters<typeof t>[0];
    if (t.has(key)) return t(key);
    return catalog?.[connectorId]?.label ?? connectorLabelFallback(connectorId);
  };
}
