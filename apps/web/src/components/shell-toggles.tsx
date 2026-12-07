import { Eye, EyeOff, Moon, Sun } from "@folio/ui/icons";
import { GlassButton } from "@folio/ui/liquid-glass/glass-button";
import { useTranslations } from "use-intl";
import { useHideBalancesToggle } from "@/lib/hooks/use-hide-balances-toggle";
import { useMountedTheme } from "@/lib/hooks/use-theme";

function useIsDark(theme: string) {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return typeof window !== "undefined" && document.documentElement.classList.contains("dark");
}

// Hide balances and light / dark, next to the user in the sidebar and in the phone's top bar.
export function ShellToggles() {
  const t = useTranslations("Sidebar");
  const { hideBalances, setHideBalances } = useHideBalancesToggle();
  const { theme, setTheme } = useMountedTheme();
  const dark = useIsDark(theme);
  return (
    <div className="flex shrink-0 items-center gap-2">
      <GlassButton
        size="sm"
        aria-label={hideBalances ? t("showBalances") : t("hideBalances")}
        aria-pressed={hideBalances ?? false}
        disabled={hideBalances == null}
        icon={hideBalances ? <EyeOff className="size-5" /> : <Eye className="size-5" />}
        className="w-8 !px-0 text-muted-foreground"
        onClick={() => setHideBalances(!hideBalances)}
      />
      <GlassButton
        size="sm"
        aria-label={dark ? t("lightMode") : t("darkMode")}
        icon={dark ? <Sun className="size-5" /> : <Moon className="size-5" />}
        className="w-8 !px-0 text-muted-foreground"
        onClick={() => setTheme(dark ? "light" : "dark")}
      />
    </div>
  );
}
