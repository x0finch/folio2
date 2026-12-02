import { describe, expect, it } from "vitest";
import * as contract from "../src";
import { dayBucketOf, MS_PER_DAY, normalizeSymbol } from "../src";
import { valuate } from "../src/valuate";

// The contract layer has only types, ports and constants; this pins that it must not know any data source.

describe("this layer knows no upstream", () => {
  it("the export surface has no data source's name", () => {
    const vendorish = /cgk|coingecko|coinmarketcap|\bcmc\b|coin_?id|zerion|coinstats/i;
    const offenders = Object.keys(contract).filter((k) => vendorish.test(k));
    expect(offenders).toEqual([]);
  });

  it("`namer` is reported by the injected upstream; the contract layer presets no value", () => {
    // A `CGK_NAMER`-like constant appearing here would turn the case above red; this one pins that no default exists.
    const values = Object.values(contract).filter((v) => typeof v === "string");
    expect(values.filter((v) => /coingecko|coinmarketcap/i.test(v))).toEqual([]);
  });
});

describe("day buckets", () => {
  it("cut by UTC day; bucket start = bucket x one day", () => {
    const noon = Date.UTC(2023, 10, 14, 12);
    const bucket = dayBucketOf(noon);
    expect(bucket).toBe(Math.floor(noon / MS_PER_DAY));
    expect(bucket * MS_PER_DAY).toBe(Date.UTC(2023, 10, 14));
    // Any two moments in one day land in one bucket; across midnight they differ.
    expect(dayBucketOf(Date.UTC(2023, 10, 14, 23, 59))).toBe(bucket);
    expect(dayBucketOf(Date.UTC(2023, 10, 15))).toBe(bucket + 1);
  });
});

describe("symbol normalisation (the store keys by key only; normalisation is the caller's)", () => {
  it("trim + uppercase", () => {
    expect(normalizeSymbol("  usdc ")).toBe("USDC");
    expect(normalizeSymbol("BTC")).toBe("BTC");
  });
});

describe("valuate", () => {
  // Valuation priority truth table; amount=10 fixed, checks unit selection + value=amount x unit.
  describe("valuate", () => {
    describe("self-first (default)", () => {
      it("own price + source price: uses own", () => {
        expect(valuate(10, 2, 3, "self-first")).toEqual({ unitPrice: 2, value: 20 });
      });
      it("no own price: source fills in", () => {
        expect(valuate(10, undefined, 3, "self-first")).toEqual({ unitPrice: 3, value: 30 });
      });
      it("own price, no source price: uses own", () => {
        expect(valuate(10, 2, undefined, "self-first")).toEqual({ unitPrice: 2, value: 20 });
      });
      it("neither: undefined (the caller keeps the original value)", () => {
        expect(valuate(10, undefined, undefined, "self-first")).toBeUndefined();
      });
    });

    describe("source-first (switch on)", () => {
      it("source price + own price: uses source", () => {
        expect(valuate(10, 2, 3, "source-first")).toEqual({ unitPrice: 3, value: 30 });
      });
      it("no source price: own as fallback", () => {
        expect(valuate(10, 2, undefined, "source-first")).toEqual({ unitPrice: 2, value: 20 });
      });
      it("source price, no own: uses source", () => {
        expect(valuate(10, undefined, 3, "source-first")).toEqual({ unitPrice: 3, value: 30 });
      });
      it("neither: undefined", () => {
        expect(valuate(10, undefined, undefined, "source-first")).toBeUndefined();
      });
    });

    it("unit=0 counts as a value (not missing)", () => {
      // 0 is a legal price (e.g. a token whose depth went to zero); `??` falls back only for null/undefined, not 0.
      expect(valuate(10, 0, 5, "self-first")).toEqual({ unitPrice: 0, value: 0 });
    });
  });
});
