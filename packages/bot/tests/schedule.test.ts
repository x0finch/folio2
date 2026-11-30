import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { WAKE } from "../src";
import { schedule } from "../src/capabilities/schedule";
import { callTool, SILENT } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

const pendingWakes = (rig: ReturnType<typeof makeRig>) =>
  rig.store.events(OWNER, { status: "pending", kind: WAKE });

const wakeUps = (rig: ReturnType<typeof makeRig>) =>
  rig.brain.inputs.at(-1)?.picture.find((section) => section.title === "Your pending wake-ups")
    ?.body ?? "";

describe("it schedules itself", () => {
  it("wakes at the time it set, with its note to self, and not before", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        rig.brain.script((input) =>
          Effect.as(
            callTool(input, "wake_me", { in_minutes: 30, note: "check the ETH long" }),
            SILENT,
          ),
        );
        yield* bot.drain;
        yield* TestClock.adjust(29 * MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
        expect(rig.brain.inputs.at(-1)?.trigger.kind).toBe(WAKE);
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain("check the ETH long");
      }),
    ));

  it("wakes at an absolute time it named", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        rig.brain.script((input) =>
          Effect.as(
            callTool(input, "wake_me", { at: "1970-01-01T02:00:00Z", note: "funding flips" }),
            SILENT,
          ),
        );
        yield* bot.drain;
        expect((yield* pendingWakes(rig)).map((event) => event.dueAt)).toEqual([2 * HOUR]);
      }),
    ));

  it("is told no when it names both a delay and a time, or neither", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            results.push(
              yield* callTool(input, "wake_me", {
                in_minutes: 30,
                at: "1970-01-01T02:00:00Z",
                note: "both",
              }),
              yield* callTool(input, "wake_me", { note: "neither" }),
              yield* callTool(input, "wake_me", { at: "tomorrow-ish", note: "not a time" }),
              yield* callTool(input, "wake_me", { in_minutes: 30 }),
            );
            return SILENT;
          }),
        );
        yield* bot.drain;
        expect(results).toEqual([
          { failed: expect.stringContaining("exactly one") },
          { failed: expect.stringContaining("exactly one") },
          { failed: expect.stringContaining("not a time") },
          { failed: expect.stringContaining("note") },
        ]);
        expect((yield* pendingWakes(rig)).map((event) => event.provenance)).toEqual(["self"]);
      }),
    ));

  it("never goes dark: a run that set nothing is woken by the system, again and again", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(yield* pendingWakes(rig)).toMatchObject([{ dueAt: 6 * HOUR, provenance: "self" }]);
        yield* TestClock.adjust(6 * HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual(["first-run", WAKE]);
        expect(yield* pendingWakes(rig)).toMatchObject([{ dueAt: 12 * HOUR, provenance: "self" }]);
      }),
    ));

  it("is not given a fallback when it already has a wake-up", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        rig.brain.script((input) =>
          Effect.as(callTool(input, "wake_me", { in_minutes: 60, note: "mine" }), SILENT),
        );
        yield* bot.drain;
        expect((yield* pendingWakes(rig)).map((event) => event.text)).toEqual(["mine"]);
      }),
    ));

  it("cannot wake itself in a tight loop", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule({ minIntervalMs: 10 * MINUTE })]);
        const bot = yield* rig.boot();
        let result: unknown;
        rig.brain.script((input) =>
          Effect.gen(function* () {
            result = yield* callTool(input, "wake_me", { in_minutes: 0.01, note: "again!" });
            return SILENT;
          }),
        );
        yield* bot.drain;
        expect(result).toMatchObject({
          moved_to_minimum: true,
          due_at: "1970-01-01T00:10:00.000Z",
          message: expect.stringContaining("minimum of 10 minutes"),
        });
        yield* TestClock.adjust(9 * MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
      }),
    ));

  it("cannot flood itself with wake-ups", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule({ maxPending: 2 })]);
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            for (const minutes of [10, 20, 30])
              results.push(
                yield* callTool(input, "wake_me", { in_minutes: minutes, note: `n${minutes}` }),
              );
            return SILENT;
          }),
        );
        yield* bot.drain;
        expect(results[1]).toMatchObject({ moved_to_minimum: false });
        expect(results[2]).toEqual({ failed: expect.stringContaining("limit 2") });
        expect((yield* pendingWakes(rig)).map((event) => event.text)).toEqual(["n10", "n20"]);
      }),
    ));

  it("can cancel a wake-up, and the cancelled one never fires", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        let listed: unknown;
        let unknownId: unknown;
        rig.brain.script(
          (input) =>
            Effect.gen(function* () {
              yield* callTool(input, "wake_me", { in_minutes: 30, note: "sell everything" });
              yield* callTool(input, "wake_me", { in_minutes: 60, note: "check funding" });
              return SILENT;
            }),
          (input) =>
            Effect.gen(function* () {
              listed = yield* callTool(input, "list_wakes");
              const first = (listed as ReadonlyArray<{ readonly id: string }>)[0];
              yield* callTool(input, "cancel_wake", { id: first?.id });
              unknownId = yield* callTool(input, "cancel_wake", { id: "nope" });
              return SILENT;
            }),
        );
        yield* bot.drain;
        yield* bot.receive({ id: "m1", provenance: "owner", text: "do not sell" });
        yield* bot.drain;
        expect(listed).toEqual([
          { id: expect.any(String), due_at: "1970-01-01T00:30:00.000Z", note: "sell everything" },
          { id: expect.any(String), due_at: "1970-01-01T01:00:00.000Z", note: "check funding" },
        ]);
        expect(unknownId).toEqual({ failed: expect.stringContaining("nope") });
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const wakes = rig.brain.inputs.filter((input) => input.trigger.kind === WAKE);
        expect(wakes.map((input) => input.trigger.instruction)).toEqual([
          expect.stringContaining("check funding"),
        ]);
        expect(wakes[0]?.trigger.instruction).not.toContain("sell everything");
        expect(yield* rig.store.events(OWNER, { status: "cancelled", kind: WAKE })).toMatchObject([
          { text: "sell everything", reason: expect.any(String) },
        ]);
      }),
    ));

  it("starts every run knowing its pending wake-ups", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        rig.brain.script((input) =>
          Effect.as(
            callTool(input, "wake_me", { in_minutes: 90, note: "check the ETH long" }),
            SILENT,
          ),
        );
        yield* bot.drain;
        expect(wakeUps(rig)).toBe("None pending.");
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hi" });
        yield* bot.drain;
        expect(wakeUps(rig)).toContain("1970-01-01T01:30:00.000Z");
        expect(wakeUps(rig)).toContain("check the ETH long");
      }),
    ));

  it("does not count the wake-up it is running as still pending", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule({ maxPending: 1 })]);
        const bot = yield* rig.boot();
        let result: unknown;
        rig.brain.script(
          () => Effect.succeed(SILENT),
          (input) =>
            Effect.gen(function* () {
              result = yield* callTool(input, "wake_me", { in_minutes: 30, note: "next" });
              return SILENT;
            }),
        );
        yield* bot.drain;
        yield* TestClock.adjust(6 * HOUR);
        yield* bot.drain;
        expect(wakeUps(rig)).toBe("None pending.");
        expect(result).toMatchObject({ note: "next" });
      }),
    ));
});
