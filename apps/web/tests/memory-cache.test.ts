import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCache } from "@/lib/server/platform/memory-cache";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("memory cache", () => {
  it("returns what was stored until the TTL passes, then forgets it", () => {
    const cache = createMemoryCache<string>({ maxBytes: 100, ttlMs: 1_000 });
    cache.set("a", "one", 3);
    vi.setSystemTime(Date.now() + 999);
    expect(cache.get("a")).toBe("one");
    vi.setSystemTime(Date.now() + 1);
    expect(cache.get("a")).toBeUndefined();
  });

  it("stays within its byte budget by dropping the least recently used", () => {
    const cache = createMemoryCache<string>({ maxBytes: 30, ttlMs: 60_000 });
    cache.set("a", "A", 10);
    cache.set("b", "B", 10);
    cache.set("c", "C", 10);
    // Reading `a` makes `b` the oldest.
    expect(cache.get("a")).toBe("A");
    cache.set("d", "D", 10);

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("A");
    expect(cache.get("c")).toBe("C");
    expect(cache.get("d")).toBe("D");
  });

  it("a large entry evicts as many as it needs; one over the whole budget is not stored", () => {
    const cache = createMemoryCache<string>({ maxBytes: 30, ttlMs: 60_000 });
    cache.set("a", "A", 10);
    cache.set("b", "B", 10);
    cache.set("big", "BIG", 25);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("big")).toBe("BIG");

    cache.set("huge", "HUGE", 31);
    expect(cache.get("huge")).toBeUndefined();
    expect(cache.get("big")).toBe("BIG");
  });

  it("overwriting a key replaces its value, size and expiry", () => {
    const cache = createMemoryCache<string>({ maxBytes: 30, ttlMs: 1_000 });
    cache.set("a", "old", 25);
    vi.setSystemTime(Date.now() + 900);
    cache.set("a", "new", 5);
    cache.set("b", "B", 25);
    vi.setSystemTime(Date.now() + 900);

    expect(cache.get("a")).toBe("new");
    expect(cache.get("b")).toBe("B");
  });
});
