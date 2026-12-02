import { Clock, Duration, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { defineUpstream } from "../../src/runtime/define";
import { make, type RateLimit, type RateLimitOptions } from "../../src/runtime/ratelimit";
import { httpStub, jsonResponse, runClient } from "../../src/runtime/testing";

// Timing asserts run on TestClock, never the wall clock. `process` cursors are module-level per
// key, so each case uses a distinct key.

let seq = 0;
const freshKey = () => `test:${seq++}`;

// Forks the task, advances `ms`, reports whether it finished. Adjust even for 0 ms: it yields,
// otherwise the fresh fiber never runs and the poll is always None.
const settledAfter = (
  options: Omit<RateLimitOptions, "key"> & { key?: string },
  ms: number,
  use: (gate: RateLimit) => Effect.Effect<unknown>,
): Promise<boolean> =>
  Effect.gen(function* () {
    const gate = yield* make({ key: options.key ?? freshKey(), ...options });
    const fiber = yield* Effect.forkChild(use(gate));
    yield* TestClock.adjust(Duration.millis(ms));
    return (yield* Effect.sync(() => fiber.pollUnsafe())) !== undefined;
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

const nTimes = (n: number) => (gate: RateLimit) =>
  Effect.all(Array.from({ length: n }, (_, i) => gate(Effect.succeed(i))));

describe("scope: process — GCRA slot cursor", () => {
  const shared = (over: Partial<RateLimitOptions> = {}) =>
    ({ limit: 1, interval: "125 millis", scope: "process", ...over }) as const;

  it("burst = (limit-1) spacings", async () => {
    const o = shared({ limit: 5, interval: "1 seconds" });
    expect(await settledAfter(o, 0, nTimes(5))).toBe(true);
    expect(await settledAfter(shared({ limit: 5, interval: "1 seconds" }), 199, nTimes(6))).toBe(
      false,
    );
    expect(await settledAfter(shared({ limit: 5, interval: "1 seconds" }), 200, nTimes(6))).toBe(
      true,
    );
  });

  it("cursor is shared across make calls (same key) — what memory can't do", async () => {
    const key = freshKey();
    const o = shared({ key });
    expect(await settledAfter(o, 0, nTimes(1))).toBe(true); // slot 0, cursor → 125
    expect(await settledAfter(o, 0, nTimes(1))).toBe(false); // slot 125, waits; cursor → 250
    expect(await settledAfter(o, 250, nTimes(1))).toBe(true); // slot 250
  });

  it("different keys have separate quotas", async () => {
    expect(await settledAfter(shared(), 0, nTimes(1))).toBe(true);
    expect(await settledAfter(shared(), 0, nTimes(1))).toBe(true); // new key
  });

  it("idling refills the burst, and only the burst", async () => {
    const sentAt = await Effect.gen(function* () {
      const gate = yield* make({ key: freshKey(), limit: 2, interval: "100 millis" });
      const at: number[] = [];
      const send = gate(
        Effect.flatMap(Clock.currentTimeMillis, (t) => Effect.sync(() => at.push(t))),
      );
      yield* Effect.all([send, send]);
      yield* TestClock.adjust(Duration.millis(10_000));
      const fiber = yield* Effect.forkChild(Effect.all([send, send, send]));
      yield* TestClock.adjust(Duration.millis(1_000));
      yield* Fiber.join(fiber);
      return at;
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    // 50 ms spacing, 50 ms burst: the idle cursor must not let a backlog of slots through at once.
    expect(sentAt).toEqual([0, 0, 10_000, 10_000, 10_050]);
  });
});

describe("scope: process — concurrency", () => {
  // `Effect.all` is sequential by default, so the slot-grab atomicity needs explicit concurrency.

  const stamped = (seen: number[]) => (gate: RateLimit) =>
    Effect.all(
      Array.from({ length: 5 }, () =>
        gate(Effect.flatMap(Clock.currentTimeMillis, (t) => Effect.sync(() => seen.push(t)))),
      ),
      { concurrency: "unbounded" },
    );

  it("5 concurrent fibers each get a distinct slot; spacing holds", async () => {
    const seen: number[] = [];
    const key = freshKey();
    await Effect.gen(function* () {
      const gate = yield* make({ key, limit: 1, interval: "125 millis", scope: "process" });
      const fiber = yield* Effect.forkChild(stamped(seen)(gate));
      yield* TestClock.adjust(Duration.millis(1000));
      yield* Fiber.join(fiber);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

    // limit=1 → 125ms spacing, no burst: 0 / 125 / 250 / 375 / 500.
    expect([...seen].sort((a, b) => a - b)).toEqual([0, 125, 250, 375, 500]);
    // No two on the same slot (that would be a leak).
    expect(new Set(seen).size).toBe(5);
  });

  it("with a burst: the first `limit` pass together, the rest are spaced", async () => {
    const seen: number[] = [];
    const key = freshKey();
    await Effect.gen(function* () {
      const gate = yield* make({ key, limit: 3, interval: "300 millis", scope: "process" });
      const fiber = yield* Effect.forkChild(stamped(seen)(gate));
      yield* TestClock.adjust(Duration.millis(1000));
      yield* Fiber.join(fiber);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

    // 100ms spacing, 200ms burst → first 3 at 0, then one every 100ms.
    expect([...seen].sort((a, b) => a - b)).toEqual([0, 0, 0, 100, 200]);
  });

  it("two connections of one upstream (two accounts, two requests) draw from one budget", async () => {
    const acme = defineUpstream({
      id: `acme-${seq++}`,
      label: "Acme",
      base: "https://api.acme.test",
      limits: { default: { limit: 1, window: "1 seconds", scope: "egress" } },
    });
    const stub = httpStub(() => jsonResponse({}));
    const settled = await runClient(
      stub,
      Effect.gen(function* () {
        const first = yield* acme.connect({});
        const second = yield* acme.connect({});
        yield* first.request("/a", Schema.Unknown);
        const fiber = yield* Effect.forkChild(second.request("/b", Schema.Unknown));
        yield* TestClock.adjust(Duration.millis(999));
        const early = fiber.pollUnsafe() !== undefined;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Fiber.join(fiber);
        return early;
      }),
      "process",
    );
    expect(settled).toBe(false);
    expect(stub.calls).toHaveLength(2);
  });
});

describe("Retry-After hold", () => {
  it("after a 429 with Retry-After, every connection to that host fails at once, unsent, until it passes; other hosts are asked", async () => {
    const acme = defineUpstream({
      id: `acme-${seq++}`,
      label: "Acme",
      base: "https://api.acme.test",
      hosts: { futures: { base: "https://futures.acme.test" } },
    });
    const stub = httpStub((request, nth) =>
      nth === 0 && request.url.pathname === "/limited"
        ? new Response("{}", { status: 429, headers: { "retry-after": "30" } })
        : jsonResponse({}),
    );
    const outcomes = await runClient(
      stub,
      Effect.gen(function* () {
        const mine = yield* acme.connect({});
        // Another account's connection: the hold belongs to the host, not to the connection.
        const theirs = yield* acme.connect({});
        const limited = yield* Effect.flip(mine.request("/limited", Schema.Unknown));
        const held = yield* Effect.flip(theirs.request("/held", Schema.Unknown));
        yield* theirs.host("futures")("/elsewhere", Schema.Unknown);
        yield* TestClock.adjust(Duration.seconds(30));
        yield* theirs.request("/after", Schema.Unknown);
        return { limited, held };
      }),
      "process",
    );
    expect(outcomes.limited).toMatchObject({
      _tag: "UpstreamRateLimitError",
      retryAfterMs: 30_000,
    });
    expect(outcomes.held).toMatchObject({ _tag: "UpstreamRateLimitError", retryAfterMs: 30_000 });
    expect(stub.calls.map((c) => c.request.url.pathname)).toEqual([
      "/limited",
      "/elsewhere",
      "/after",
    ]);
  });
});
