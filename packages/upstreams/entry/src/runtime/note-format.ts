import type { Note } from "@folio/connectors-basic";

// Number formats for note text, shared so every venue's notes read the same.
const upTo = (maximumFractionDigits: number): ((n: number) => string) => {
  const format = new Intl.NumberFormat("en-US", { maximumFractionDigits });
  return (n) => format.format(n);
};

/** Up to 8 decimals (`1,234.5`, `0.00012345`). */
export const formatAmount = upTo(8);

export const formatWhole = upTo(0);

/** Venues whose futures positions aren't read say so the same way; the app words it per language. */
export const FUTURES_NOT_COUNTED: Note = {
  title: "Futures not included",
  icon: "info",
  content:
    "Open futures positions and their unrealized profit or loss are not counted in this balance.",
  says: "futuresNotCounted",
};
