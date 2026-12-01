// Number formats for note text, shared so every venue's notes read the same.
const upTo = (maximumFractionDigits: number): ((n: number) => string) => {
  const format = new Intl.NumberFormat("en-US", { maximumFractionDigits });
  return (n) => format.format(n);
};

/** Up to 8 decimals (`1,234.5`, `0.00012345`). */
export const formatAmount = upTo(8);

/** Up to 2 decimals, no sign or currency. */
export const formatCents = upTo(2);

export const formatWhole = upTo(0);
