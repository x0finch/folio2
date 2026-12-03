import { z } from "zod";
import { DECIMAL_MAX, type DecimalIssue, readDecimal } from "@/lib/core/decimal-input";

// `params.code` is the `InputFailure` code the client words the refusal with.

/** A quantity, price or fee a form sends as a number: zero or more, never absurd. */
export const DecimalNumber = z
  .number()
  .refine((v) => v >= 0, { message: "must not be negative", params: { code: "negative" } })
  .refine((v) => v <= DECIMAL_MAX, {
    message: `must be at most ${DECIMAL_MAX}`,
    params: { code: "tooLarge" },
  });

/** The refusal of a quantity that must move the holding (anything but an Adjust), on `amount`. */
export const NOT_POSITIVE_AMOUNT = {
  code: "custom" as const,
  path: ["amount"],
  message: "must be more than 0",
  params: { code: "notPositive" },
};

const WHY: Record<DecimalIssue | "required", string> = {
  required: "is empty",
  comma: "uses a comma as the decimal mark",
  notNumber: "is not a number",
  negative: "must not be negative",
  notPositive: "must be more than 0",
  tooLarge: `must be at most ${DECIMAL_MAX}`,
};

export type TypedDecimal =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly code: DecimalIssue | "required"; readonly why: string };

/**
 * A number typed as text (the manual account form sends its first holding that way), read with a dot
 * as the decimal mark, as the form reads it: the value, or the code and reason the field is refused with.
 */
export const readTypedDecimal = (raw: unknown, allowZero: boolean): TypedDecimal => {
  const read = readDecimal(typeof raw === "string" || typeof raw === "number" ? String(raw) : "", {
    decimalMark: ".",
    allowZero,
  });
  if (read.kind === "ok") return { ok: true, value: read.value };
  const code = read.kind === "empty" ? "required" : read.issue;
  return { ok: false, code, why: WHY[code] };
};
