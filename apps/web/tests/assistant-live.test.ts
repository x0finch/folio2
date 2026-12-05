import type { BotSignal } from "@folio/bot";
import { Effect, Fiber, PubSub, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { liveBackoffMs, parseLiveEvent } from "@/lib/core/assistant-live";
import { HEARTBEAT_FRAME, LIVE_HEARTBEAT_MS, liveStream } from "@/lib/server/assistant/live";

// The assistant's event stream as the route sends it, on the test clock: what an open page reads,
// and the heartbeat that keeps the proxy from closing an idle stream.

const run = <A>(effect: Effect.Effect<A>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

/** Collects what the stream writes while `drive` runs, then stops it. */
const written = (drive: (hub: PubSub.PubSub<BotSignal>) => Effect.Effect<void>) =>
  run(
    Effect.gen(function* () {
      const hub = yield* PubSub.unbounded<BotSignal>();
      const frames: string[] = [];
      const fiber = yield* liveStream(
        Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
      ).pipe(
        Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* drive(hub);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      return frames;
    }),
  );

describe("the assistant's live stream", () => {
  it("opens with a retry hint, then says what happens; a run that started on its own never says what it wrote", async () => {
    const frames = await written((hub) =>
      Effect.gen(function* () {
        yield* PubSub.publish(hub, { _tag: "RunStarted", runId: "r1", kind: "wake" });
        yield* PubSub.publish(hub, {
          _tag: "Part",
          runId: "r1",
          part: { type: "text-delta", delta: "Your balance is 4,200" },
        });
        yield* PubSub.publish(hub, {
          _tag: "Part",
          runId: "r1",
          part: { type: "tool-call", name: "get_overview" },
        });
        yield* PubSub.publish(hub, {
          _tag: "Part",
          runId: "r1",
          part: { type: "tool-result", name: "get_overview", ok: true },
        });
        // Only its tag is read; the record it carries is never sent.
        yield* PubSub.publish(hub, {
          _tag: "RunEnded",
          run: { summary: "Told them 4,200" },
        } as unknown as BotSignal);
      }),
    );
    expect(frames).toEqual([
      "retry: 5000\n\n",
      'event: run-started\ndata: {"type":"run-started","kind":"wake"}\n\n',
      'event: tool\ndata: {"type":"tool","name":"get_overview"}\n\n',
      'event: run-ended\ndata: {"type":"run-ended"}\n\n',
    ]);
  });

  it("says the answer to the owner's own message as it is written, and when it starts over", async () => {
    const part = (part: Extract<BotSignal, { _tag: "Part" }>["part"]): BotSignal => ({
      _tag: "Part",
      runId: "r1",
      part,
    });
    const frames = await written((hub) =>
      Effect.gen(function* () {
        yield* PubSub.publish(hub, { _tag: "RunStarted", runId: "r1", kind: "message" });
        yield* PubSub.publish(hub, part({ type: "text-delta", delta: "All goo" }));
        yield* PubSub.publish(hub, part({ type: "text-reset" }));
        yield* PubSub.publish(hub, part({ type: "text-delta", delta: "Up 2%." }));
        yield* PubSub.publish(hub, { _tag: "RunEnded", run: {} } as unknown as BotSignal);
        // Nothing is running now: text with no run to belong to is not passed on.
        yield* PubSub.publish(hub, part({ type: "text-delta", delta: "stray" }));
      }),
    );
    expect(frames.slice(2)).toEqual([
      'event: text\ndata: {"type":"text","delta":"All goo"}\n\n',
      'event: text-reset\ndata: {"type":"text-reset"}\n\n',
      'event: text\ndata: {"type":"text","delta":"Up 2%."}\n\n',
      'event: run-ended\ndata: {"type":"run-ended"}\n\n',
    ]);
  });

  it("beats once per interval while idle, not at once", async () => {
    const frames = await written(() =>
      Effect.gen(function* () {
        yield* TestClock.adjust(LIVE_HEARTBEAT_MS - 1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(LIVE_HEARTBEAT_MS);
      }),
    );
    expect(frames.filter((frame) => frame === HEARTBEAT_FRAME)).toHaveLength(2);
    expect(frames[0]).toBe("retry: 5000\n\n");
  });
});

describe("the page's side of it", () => {
  it("reads the events it knows and nothing else", () => {
    expect(parseLiveEvent('{"type":"tool","name":"pin"}')).toEqual({ type: "tool", name: "pin" });
    expect(parseLiveEvent('{"type":"run-ended"}')).toEqual({ type: "run-ended" });
    expect(parseLiveEvent('{"type":"tool"}')).toBeNull();
    expect(parseLiveEvent('{"type":"text","delta":"hi"}')).toEqual({ type: "text", delta: "hi" });
    expect(parseLiveEvent('{"type":"text-reset"}')).toEqual({ type: "text-reset" });
    expect(parseLiveEvent('{"type":"text","text":"hi"}')).toBeNull();
    expect(parseLiveEvent("not json")).toBeNull();
  });

  it("waits longer after each failure to reconnect, up to a minute", () => {
    expect([1, 2, 3, 4, 7, 20].map(liveBackoffMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 60_000, 60_000,
    ]);
  });
});
