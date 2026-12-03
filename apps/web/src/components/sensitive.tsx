import { cn } from "@folio/ui";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { PEEK_MS } from "@/lib/hooks/balance-privacy";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";

// Stands in for the real value while balance privacy is on: the value is not rendered at all, so
// copy, find-in-page and screen readers cannot reach it, and the blurred mask has one width so it
// does not give the size away either. A tap peeks at this one figure for PEEK_MS, and leaving the
// page or the window ends the peek early. Passes children through untouched when privacy is off.

// em-relative: amounts range from xs to 5xl, so the blur must scale with font size.
const BLUR_RADIUS = "0.4em";
const MASK = "••••";
// Blur alone leaves large glyph edges legible; the same-color currentColor glow smears them.
const BLURRED: CSSProperties = {
  filter: `blur(${BLUR_RADIUS})`,
  textShadow: `0 0 ${BLUR_RADIUS} currentColor`,
};

function usePeek(): [boolean, (next: boolean) => void] {
  const [peeking, setPeeking] = useState(false);
  useEffect(() => {
    if (!peeking) return;
    const end = () => setPeeking(false);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") end();
    };
    const timer = window.setTimeout(end, PEEK_MS);
    window.addEventListener("blur", end);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("blur", end);
      document.removeEventListener("visibilitychange", onVisibility);
      // Also runs when a kept-alive page is hidden by navigation: the peek must not outlive it.
      end();
    };
  }, [peeking]);
  return [peeking, setPeeking];
}

export function Sensitive({ children, className }: { children: ReactNode; className?: string }) {
  const t = useTranslations("Common");
  const { hidden } = useBalancePrivacy();
  const [peeking, setPeeking] = usePeek();

  if (!hidden) return <>{children}</>;

  // Swallow the click so it doesn't trigger the element underneath (e.g. the hero total toggle).
  const toggle = () => setPeeking(!peeking);
  return (
    // biome-ignore lint/a11y/useSemanticElements: often nested inside an existing <button>/<a>, where a real <button> would be invalid
    <span
      role="button"
      tabIndex={0}
      aria-pressed={peeking}
      aria-label={peeking ? undefined : t("balanceHidden")}
      onClick={(e) => {
        e.stopPropagation();
        toggle();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          toggle();
        }
      }}
      className={cn("inline-flex cursor-pointer select-none", className)}
    >
      {peeking ? (
        children
      ) : (
        <span aria-hidden className="inline-block" style={BLURRED}>
          {MASK}
        </span>
      )}
    </span>
  );
}
