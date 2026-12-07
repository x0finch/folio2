import { cn } from "@folio/ui";

// beUI's sliding pill sits under the selected trigger, so only the others carry their own fill and border.
export const stripTabClass = (selected: boolean) =>
  cn("h-8 border", selected ? "border-transparent" : "border-border bg-card/70");
