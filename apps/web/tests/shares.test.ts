import { describe, expect, it } from "vitest";
import { roundShares } from "@/lib/core/shares";

describe("roundShares (largest remainder)", () => {
  it("whole percents of the insights 'by chain' set never add to 101; sub-1% slices stay under 1", () => {
    // 80.71 / 15.93 / 1.87 / 0.67 / 0.81 of 100 → rounding each gives 81 + 16 + 2 + 1 + 1 = 101.
    // The two below 1% are not raised to a whole point: they read as "<1%".
    expect(roundShares([80.71, 15.93, 1.87, 0.67, 0.81])).toEqual([81, 16, 2, 0, 0]);
    expect(roundShares([60.4, 39.6])).toEqual([60, 40]);
  });

  it("equal values show equal shares: tied entries take a leftover unit together or not at all", () => {
    expect(roundShares([1, 1, 1])).toEqual([33, 33, 33]);
    // Two accounts of $29,645 in a $7,238,309 total (0.41% each): both under 1, neither raised.
    expect(roundShares([7_179_019, 29_645, 29_645])).toEqual([99, 0, 0]);
    // 12.5 / 12.5 / 75: the tied pair cannot share one unit, the 75 already is whole.
    expect(roundShares([1, 1, 6])).toEqual([12, 12, 75]);
    // 33.4 / 33.4 / 33.2 leaves 1 unit: the pair cannot split it, and the smaller third must not
    // take it and show more than the two larger ones.
    expect(roundShares([334, 334, 332])).toEqual([33, 33, 33]);
    // 10.6 ×3 / 10.5 / 57.7 leaves 3 units: 57.7 takes one, the three cannot share two, and 10.5
    // must not become 11 beside three 10.6s shown as 10.
    expect(roundShares([106, 106, 106, 105, 577])).toEqual([10, 10, 10, 10, 58]);
    // 40.8 / 40.8 / 18.4 leaves 2 units: the pair takes both.
    expect(roundShares([408, 408, 184])).toEqual([41, 41, 18]);
  });

  it("one decimal: 99.2 / 0.8 stay as they are and add to 100", () => {
    expect(roundShares([992, 8], 1)).toEqual([99.2, 0.8]);
    expect(roundShares([2, 1], 1)).toEqual([66.7, 33.3]);
  });

  it("nothing positive → all zero; a negative entry takes no share", () => {
    expect(roundShares([0, 0])).toEqual([0, 0]);
    expect(roundShares([-50, 100])).toEqual([0, 100]);
  });
});
