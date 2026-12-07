import { Tabs, TabsList, TabsTrigger } from "@folio/ui";
import { useLocale, useTranslations } from "use-intl";
import { CurrencySwitcher } from "@/components/currency-switcher";
import { useHideBalancesToggle } from "@/lib/hooks/use-hide-balances-toggle";
import { type Theme, useMountedTheme } from "@/lib/hooks/use-theme";
import { storeLocale } from "@/lib/i18n/locale-preference";
import { SettingRow, SettingSwitchRow } from "./setting-row";
import { SettingsSection } from "./settings-section";

// Language tabs show autonyms, which are not localized.
export function AppearanceCard() {
  const t = useTranslations("Settings");
  const locale = useLocale();
  // useMountedTheme renders "system" until mounted to avoid a hydration mismatch.
  const { theme: themeValue, setTheme } = useMountedTheme();

  function setLocale(next: string) {
    if (next === locale) return;
    storeLocale(next);
  }

  const { hideBalances, setHideBalances } = useHideBalancesToggle();

  return (
    <SettingsSection title={t("appearance")}>
      <SettingRow label={t("theme")}>
        <Tabs value={themeValue} onValueChange={(v) => setTheme(v as Theme)} variant="pill">
          <TabsList>
            <TabsTrigger value="light">{t("themeLight")}</TabsTrigger>
            <TabsTrigger value="dark">{t("themeDark")}</TabsTrigger>
            <TabsTrigger value="system">{t("themeSystem")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </SettingRow>
      <SettingRow label={t("language")}>
        <Tabs value={locale} onValueChange={setLocale} variant="pill">
          <TabsList>
            <TabsTrigger value="zh">中</TabsTrigger>
            <TabsTrigger value="en">EN</TabsTrigger>
          </TabsList>
        </Tabs>
      </SettingRow>
      <SettingRow label={t("currency")}>
        <CurrencySwitcher />
      </SettingRow>
      <SettingSwitchRow
        label={t("hideBalances")}
        // Renders off (disabled) until loaded; fail-closed hiding is handled by the provider.
        checked={hideBalances ?? false}
        disabled={hideBalances == null}
        onCheckedChange={setHideBalances}
      />
    </SettingsSection>
  );
}
