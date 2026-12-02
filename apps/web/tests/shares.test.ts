import { describe, expect, it } from "vitest";
import { roundShares } from "@/lib/core/shares";

describe("roundShares (largest remainder)", () => {
  it("whole percents of the insights 'by chain' set add to 100, not 101", () => {
    // 80.71 / 15.93 / 1.87 / 0.67 / 0.81 of 100 → rounding each gives 81 + 16 + 2 + 1 + 1 = 101.
    expect(roundShares([80.71, 15.93, 1.87, 0.67, 0.81])).toEqual([81, 16, 2, 0, 1]);
  });

  it("three equal thirds add to 100, the leftover unit going to the first", () => {
    expect(roundShares([1, 1, 1])).toEqual([34, 33, 33]);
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
