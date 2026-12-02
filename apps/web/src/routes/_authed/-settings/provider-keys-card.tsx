import { Skeleton } from "@folio/ui";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { providerKeyStatusQuery } from "@/lib/queries/settings";
import { SettingsSection } from "./settings-section";

const KEEP_TRYING = { retry: true as const };

export function ProviderKeysCard() {
  const t = useTranslations("Settings");
  const statusQuery = useQuery({ ...providerKeyStatusQuery(), ...KEEP_TRYING });
  const status = statusQuery.data;
  return (
    <SettingsSection title={t("providerKeys")}>
      <ul className="flex flex-col gap-6 text-sm">
        {status == null ? (
          <li>
            <Skeleton className="h-5 w-full" />
          </li>
        ) : (
          status.map((k) => (
            <li key={k.key} className="flex items-center justify-between">
              <span>{k.label}</span>
              <span className={k.configured ? "text-foreground" : "text-muted-foreground"}>
                {k.configured ? t("configured") : t("notConfigured")}
              </span>
            </li>
          ))
        )}
      </ul>
    </SettingsSection>
  );
}
