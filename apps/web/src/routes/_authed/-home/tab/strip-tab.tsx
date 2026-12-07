import { cn } from "@folio/ui";
import type { KeyboardEvent, ReactNode } from "react";

// One pill of the home tab strip. The strip's GlassLens travels between pills and settles on the
// `data-glass-highlight` of the selected one: its fill is the lens colour, hidden while the lens moves.
export function StripTab({
  value,
  selected,
  onSelect,
  children,
}: {
  value: string;
  selected: boolean;
  onSelect: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(value)}
      className={cn(
        "relative inline-flex h-8 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-full border px-3.5 font-medium text-sm",
        selected
          ? "border-transparent text-background [[data-glass-traveling]_&]:text-muted-foreground"
          : "border-border bg-card/70 text-muted-foreground hover:text-foreground",
      )}
    >
      {selected && (
        <span
          data-glass-highlight
          className="absolute inset-0 rounded-full bg-foreground [[data-glass-moving]_&]:opacity-0"
        />
      )}
      <span className="relative z-20 inline-flex items-center">{children}</span>
    </button>
  );
}

// Arrow keys move the selection along the strip, as a tablist does.
export function onStripKeyDown(event: KeyboardEvent<HTMLElement>) {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (step === 0) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const at = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
  const next = tabs[(at + step + tabs.length) % tabs.length];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.click();
}
