import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Capability, WAKE } from "../src";
import { schedule } from "../src/capabilities/schedule";
import { callTool, SILENT, say } from "../src/testing";
import { MINUTE, makeRig, OWNER, run } from "./rig";

const PICKED = "openrouter:anthropic/claude-sonnet-4.5";
const ANSWERED = "anthropic:claude-default";

const echo: Capability = {
  name: "echo",
  handle: { ping: () => Effect.succeed({ _tag: "Run", instruction: "pong" }) },
};

const booted = (capabilities: ReadonlyArray<Capability> = []) =>
  Effect.gen(function* () {
    const rig = makeRig(capabilities);
    const bot = yield* rig.boot();
    yield* bot.drain;
    return { rig, bot };
  });

describe("it carries the model its owner picked, without knowing what a model is", () => {
  it("hands the pick to the brain and records the model the brain says answered", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted();
        rig.brain.script((input) =>
          Effect.succeed({ ...SILENT, text: "hi", model: `answered-by:${input.model}` }),
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hello", model: PICKED });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.model).toBe(PICKED);
        const [record] = yield* rig.store.runs(OWNER, 1);
        expect(record?.model).toBe(`answered-by:${PICKED}`);
        const [entry] = yield* bot.timeline(1);
        expect(entry?.model).toBe(`answered-by:${PICKED}`);
      }),
    ));

  it("does not remember the pick: a later message without one reaches the brain without one", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted();
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hello", model: PICKED });
        yield* bot.drain;
        rig.brain.script(() => Effect.succeed({ ...SILENT, model: ANSWERED }));
        yield* bot.receive({ id: "m2", provenance: "owner", text: "and again" });
        yield* bot.drain;
        const last = rig.brain.inputs.at(-1);
        expect(last?.trigger.events.map((event) => event.id)).toEqual(["m2"]);
        expect(last?.model).toBeUndefined();
        expect((yield* rig.store.runs(OWNER, 1))[0]?.model).toBe(ANSWERED);
      }),
    ));

  it("records no model for a run whose brain reported none", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted();
        rig.brain.script(say("hi"));
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hello", model: PICKED });
        yield* bot.drain;
        expect((yield* rig.store.runs(OWNER, 1))[0]?.model).toBeUndefined();
      }),
    ));

  it("uses the newest message's pick when several share a run", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted();
        yield* bot.receive({ id: "m1", provenance: "owner", text: "one", model: "first:pick" });
        yield* TestClock.adjust(1);
        yield* bot.receive({ id: "m2", provenance: "owner", text: "two", model: PICKED });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.trigger.events).toHaveLength(2);
        expect(rig.brain.inputs.at(-1)?.model).toBe(PICKED);
      }),
    ));

  it("goes back to the default when the newest of several messages carries no pick", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted();
        yield* bot.receive({ id: "m1", provenance: "owner", text: "one", model: PICKED });
        yield* TestClock.adjust(1);
        yield* bot.receive({ id: "m2", provenance: "owner", text: "two" });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.trigger.events).toHaveLength(2);
        expect(rig.brain.inputs.at(-1)?.model).toBeUndefined();
      }),
    ));

  it("wakes on the default: a wake-up set during a run with a pick carries no model", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted([schedule()]);
        rig.brain.script((input) =>
          Effect.as(callTool(input, "wake_me", { in_minutes: 5, note: "look again" }), SILENT),
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "watch ETH", model: PICKED });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.model).toBe(PICKED);
        const wakes = yield* rig.store.events(OWNER, { status: "pending", kind: WAKE });
        expect(wakes.map((wake) => wake.text)).toContain("look again");
        expect(wakes.filter((wake) => wake.model !== undefined)).toEqual([]);

        yield* TestClock.adjust(5 * MINUTE);
        yield* bot.drain;
        const woken = rig.brain.inputs.find((input) =>
          input.trigger.instruction.includes("look again"),
        );
        expect(woken?.trigger.kind).toBe(WAKE);
        expect(woken?.model).toBeUndefined();
      }),
    ));

  it("passes the pick through a run a capability's handler started", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* booted([echo]);
        yield* bot.receive({ id: "p1", provenance: "owner", kind: "ping", model: PICKED });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toBe("pong");
        expect(rig.brain.inputs.at(-1)?.model).toBe(PICKED);
      }),
    ));
});
