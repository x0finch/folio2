import { describe, expect, it } from "vitest";
import {
  parseCachedHideBalances,
  resolveInitialEnabled,
  serializeHideBalances,
} from "@/lib/hooks/balance-privacy";

describe("resolveInitialEnabled (fail-closed + cache)", () => {
  it("no cache → assume on (fail-closed, hide first)", () => {
    expect(resolveInitialEnabled(null)).toBe(true);
  });
  it("cache ON → on (hide immediately, no flash)", () => {
    expect(resolveInitialEnabled(true)).toBe(true);
  });
  it("cache OFF → off (no hiding, no flash)", () => {
    expect(resolveInitialEnabled(false)).toBe(false);
  });
});

describe("cache serialization", () => {
  it("round trip", () => {
    expect(parseCachedHideBalances(serializeHideBalances(true))).toBe(true);
    expect(parseCachedHideBalances(serializeHideBalances(false))).toBe(false);
  });
  it("missing / garbage → null (treated as no cache → fail-closed)", () => {
    expect(parseCachedHideBalances(null)).toBeNull();
    expect(parseCachedHideBalances("")).toBeNull();
    expect(parseCachedHideBalances("true")).toBeNull();
  });
});
