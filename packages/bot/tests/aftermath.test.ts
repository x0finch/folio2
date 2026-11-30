import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { BrainError, WAKE } from "../src";
import { budget } from "../src/capabilities/budget";
import { quietHours } from "../src/capabilities/quiet-hours";
import { schedule } from "../src/capabilities/schedule";
import { callTool, say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

const overloaded = (inputTokens: number) => () =>
  Effect.fail(
    new BrainError({
      failure: "fatal",
      detail: "bad output",
      usage: { inputTokens, outputTokens: 0 },
    }),
  );

describe("a failed run still counts", () => {
  it("charges the budget for what a failed run spent", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 1_000 })]);
        const bot = yield* rig.boot();
        rig.brain.script(overloaded(1_500));
        yield* bot.drain;
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: HOUR });
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        expect((yield* rig.store.runs(OWNER, 1))[0]?.usage.inputTokens).toBe(1_500);
      }),
    ));

  it("never goes dark, even when its only run failed", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        rig.brain.script(overloaded(0));
        yield* bot.drain;
        expect((yield* bot.pending).map((event) => event.kind)).toEqual([WAKE]);
      }),
    ));

  it("keeps nothing a failed run wrote, only what the system added after it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script((input) =>
          Effect.andThen(
            callTool(input, "wake_me", { in_minutes: 30, note: "set by a run that then failed" }),
            Effect.fail(new BrainError({ failure: "fatal", detail: "bad output" })),
          ),
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
        yield* bot.drain;
        const notes = (yield* bot.pending).map((event) => event.text);
        expect(notes).not.toContain("set by a run that then failed");
      }),
    ));
});

describe("what the system itself says is not chatter", () => {
  it("tells its owner at night that the budget is spent, at once", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([budget({ dailyTokens: 100 }), quietHours()]);
        yield* TestClock.adjust(12 * HOUR);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "I introduced myself.", { inputTokens: 500, outputTokens: 0 }));
        yield* bot.drain;
        yield* TestClock.adjust(11 * HOUR);
        yield* bot.receive({
          id: "m1",
          provenance: "owner",
          text: "you there?",
          source: "telegram",
        });
        yield* bot.drain;
        expect(rig.transport.delivered()).toMatchObject([
          { to: "telegram", reply: true, system: true },
        ]);
        expect(rig.brain.inputs).toHaveLength(1);
      }),
    ));

  it("does not spend its daily allowance of unprompted messages on failure notices", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours({ maxProactivePerDay: 0 })]);
        yield* TestClock.adjust(12 * HOUR);
        const bot = yield* rig.boot();
        rig.brain.script(overloaded(0));
        yield* bot.drain;
        expect(rig.transport.delivered()).toMatchObject([{ system: true, reply: false }]);
      }),
    ));
});
