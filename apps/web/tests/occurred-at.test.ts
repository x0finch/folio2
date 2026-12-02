import { execValidator } from "@tanstack/react-start";
import { describe, expect, it } from "vitest";
import { inputFailureOf } from "@/lib/core/input-error";
import { fromValidatorFailure } from "@/lib/server/errors";
import { OccurredAt } from "@/lib/server/manual-activities/occurred-at";

// Allowed range for a manual activity timestamp.
describe("OccurredAt", () => {
  const ok = (ms: number) => OccurredAt.safeParse(ms).success;
  const GENESIS = Date.UTC(2009, 0, 3);

  it("past time back to Bitcoin's first block -> accepted (backfilling is normal)", () => {
    expect(ok(Date.now() - 365 * 24 * 3600_000)).toBe(true);
    expect(ok(Date.UTC(2013, 4, 1))).toBe(true);
    expect(ok(GENESIS)).toBe(true);
  });

  it("before 2009-01-03 -> rejected", () => {
    expect(ok(GENESIS - 1)).toBe(false);
    expect(ok(0)).toBe(false);
  });

  it("slightly fast client clock (one minute ahead) -> still accepted", () => {
    // A strict cutoff would reject "just recorded" entries with no actionable explanation.
    expect(ok(Date.now() + 60_000)).toBe(true);
  });

  it("tomorrow / next year -> rejected", () => {
    expect(ok(Date.now() + 24 * 3600_000)).toBe(false);
    expect(ok(Date.now() + 365 * 24 * 3600_000)).toBe(false);
  });

  it("fractional -> rejected (timestamps are whole ms)", () => {
    expect(ok(1.5)).toBe(false);
  });

  it("a refusal reaches the client as its own code, for a sentence about the date", async () => {
    const refused = async (ms: number) =>
      inputFailureOf(
        fromValidatorFailure(await execValidator(OccurredAt, ms).catch((e: unknown) => e)),
      );

    expect(await refused(Date.now() + 24 * 3600_000)).toEqual({ code: "futureDate" });
    expect(await refused(0)).toEqual({ code: "tooEarly", params: { date: "2009-01-03" } });
  });
});
