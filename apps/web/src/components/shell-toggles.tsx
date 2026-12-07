import { Button } from "@folio/ui";
import { Eye, EyeOff, Moon, Sun } from "@folio/ui/icons";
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
      <Button
        variant="ghost"
        size="icon"
        aria-label={hideBalances ? t("showBalances") : t("hideBalances")}
        aria-pressed={hideBalances ?? false}
        disabled={hideBalances == null}
        className="rounded-full"
        onClick={() => setHideBalances(!hideBalances)}
      >
        {hideBalances ? <EyeOff /> : <Eye />}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={dark ? t("lightMode") : t("darkMode")}
        className="rounded-full"
        onClick={() => setTheme(dark ? "light" : "dark")}
      >
        {dark ? <Sun /> : <Moon />}
      </Button>
    </div>
  );
}
