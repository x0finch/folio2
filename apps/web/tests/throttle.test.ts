import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThrottle } from "@/lib/server/platform/throttle";

describe("throttle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets a key through up to its limit, then again in the next window", () => {
    const throttle = createThrottle({ limit: 2, windowMs: 1_000, maxKeys: 10 });
    expect([throttle.allow("a"), throttle.allow("a"), throttle.allow("a")]).toEqual([
      true,
      true,
      false,
    ]);
    expect(throttle.allow("b")).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(throttle.allow("a")).toBe(true);
  });

  it("forgets the oldest key once it tracks too many", () => {
    const throttle = createThrottle({ limit: 1, windowMs: 60_000, maxKeys: 2 });
    throttle.allow("a");
    throttle.allow("b");
    throttle.allow("c");
    expect(throttle.allow("a")).toBe(true);
    expect(throttle.allow("c")).toBe(false);
  });
});
