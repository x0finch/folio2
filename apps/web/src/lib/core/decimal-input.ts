/** Why a typed quantity or price is not taken, so the field can say so. */
type DecimalIssue = "comma" | "notNumber" | "negative" | "notPositive";

export type DecimalReading =
  | { readonly kind: "empty" }
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "issue"; readonly issue: DecimalIssue };

/** The locale's decimal mark, as `Intl` writes 1.5 there. */
export function decimalMarkOf(locale: string): string {
  return (
    new Intl.NumberFormat(locale).formatToParts(1.5).find((p) => p.type === "decimal")?.value ?? "."
  );
}

const PLAIN_DECIMAL = /^-?(\d+\.?\d*|\.\d+)$/;

/**
 * Reads a number typed into a form field. A comma is the decimal mark only where the locale writes
 * one; elsewhere it is refused rather than guessed (it could be a thousands separator).
 */
export function readDecimal(
  raw: string,
  { decimalMark, allowZero }: { decimalMark: string; allowZero: boolean },
): DecimalReading {
  let text = raw.trim();
  if (text === "") return { kind: "empty" };
  if (text.includes(",")) {
    if (decimalMark !== "," || text.includes(".") || text.split(",").length > 2) {
      return { kind: "issue", issue: "comma" };
    }
    text = text.replace(",", ".");
  }
  if (!PLAIN_DECIMAL.test(text)) return { kind: "issue", issue: "notNumber" };
  const value = Number(text);
  if (value < 0) return { kind: "issue", issue: "negative" };
  if (value === 0 && !allowZero) return { kind: "issue", issue: "notPositive" };
  return { kind: "ok", value };
}
