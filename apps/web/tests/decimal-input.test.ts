import { describe, expect, it } from "vitest";
import { decimalMarkOf, readDecimal } from "@/lib/core/decimal-input";

// What the activity form accepts as a quantity or price, and why it refuses the rest.
describe("readDecimal", () => {
  const dot = { decimalMark: ".", allowZero: false };

  it("plain decimals are read", () => {
    expect(readDecimal("0.5", dot)).toEqual({ kind: "ok", value: 0.5 });
    expect(readDecimal(" 12 ", dot)).toEqual({ kind: "ok", value: 12 });
    expect(readDecimal(".25", dot)).toEqual({ kind: "ok", value: 0.25 });
  });

  it("empty is not an error yet", () => {
    expect(readDecimal("  ", dot)).toEqual({ kind: "empty" });
  });

  it("each refusal says why: comma, not a number, negative, zero where more is needed, absurdly large", () => {
    expect(readDecimal("0,5", dot)).toEqual({ kind: "issue", issue: "comma" });
    expect(readDecimal("abc", dot)).toEqual({ kind: "issue", issue: "notNumber" });
    expect(readDecimal("1e5", dot)).toEqual({ kind: "issue", issue: "notNumber" });
    expect(readDecimal("-1", dot)).toEqual({ kind: "issue", issue: "negative" });
    expect(readDecimal("0", dot)).toEqual({ kind: "issue", issue: "notPositive" });
    expect(readDecimal("0", { ...dot, allowZero: true })).toEqual({ kind: "ok", value: 0 });
    expect(readDecimal("1000000000000000", dot)).toEqual({ kind: "ok", value: 1e15 });
    expect(readDecimal("1000000000000001", dot)).toEqual({ kind: "issue", issue: "tooLarge" });
  });

  it("where the locale writes a decimal comma, one comma is the decimal mark", () => {
    const comma = { decimalMark: ",", allowZero: false };
    expect(readDecimal("0,5", comma)).toEqual({ kind: "ok", value: 0.5 });
    expect(readDecimal("1.000,5", comma)).toEqual({ kind: "issue", issue: "comma" });
  });

  it("the decimal mark comes from the locale", () => {
    expect(decimalMarkOf("en")).toBe(".");
    expect(decimalMarkOf("zh")).toBe(".");
    expect(decimalMarkOf("de")).toBe(",");
  });
});
