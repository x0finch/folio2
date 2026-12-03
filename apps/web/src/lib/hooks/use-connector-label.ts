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

/**
 * A balance platform's name in the user's language: the platform of a manual row is `manual`, a
 * generic word with a translation; chains and venues keep their own names.
 */
export function usePlatformName(): (platform: { id: string; name: string }) => string {
  const t = useTranslations("Connectors");
  return ({ id, name }) => {
    const key = `name.${id}` as Parameters<typeof t>[0];
    return t.has(key) ? t(key) : name;
  };
}
