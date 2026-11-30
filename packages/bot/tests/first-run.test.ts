import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { FIRST_RUN, WAKE } from "../src";
import { conversation, NOTIFY } from "../src/capabilities/conversation";
import { schedule } from "../src/capabilities/schedule";
import { callTool, say } from "../src/testing";
import { MINUTE, makeRig, OWNER, run } from "./rig";

describe("its first words reach its owner", () => {
  it("sends the text of its first run to its owner as one unprompted message", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([conversation()]);
        const bot = yield* rig.boot();
        rig.brain.script(say("Hello, I am your portfolio bot. What do you want from me?"));
        yield* bot.drain;
        expect(rig.brain.inputs[0]?.trigger.instruction).toContain(
          "Your final text is sent to your owner as the introduction.",
        );
        expect(rig.transport.delivered()).toMatchObject([
          {
            text: "Hello, I am your portfolio bot. What do you want from me?",
            reply: false,
            to: "conversation",
            thread: "main",
          },
        ]);
        expect(rig.transport.delivered()).toHaveLength(1);
      }),
    ));

  it("sends nothing when its first run ends without text", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([conversation()]);
        const bot = yield* rig.boot();
        rig.brain.script(say(""));
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        expect(yield* rig.store.messages(OWNER)).toEqual([]);
      }),
    ));
});

describe("its first run counts like any other", () => {
  it("delivers what it said and wakes when it asked to", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([conversation(), schedule()]);
        const bot = yield* rig.boot();
        const told: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            told.push(
              yield* callTool(input, NOTIFY, { text: "Hello, I am your portfolio bot." }),
              yield* callTool(input, "wake_me", { in_minutes: 45, note: "look at the portfolio" }),
            );
            return {
              text: "",
              usage: { inputTokens: 10, outputTokens: 5 },
              summary: "Said hello.",
            };
          }),
        );
        yield* bot.drain;
        expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual([FIRST_RUN]);
        expect(told).toMatchObject([{ to: "conversation" }, { moved_to_minimum: false }]);
        expect(rig.transport.delivered()).toMatchObject([
          { text: "Hello, I am your portfolio bot.", reply: false },
        ]);
        expect(yield* rig.store.messages(OWNER, { status: "sent" })).toHaveLength(1);
        expect(yield* rig.store.events(OWNER, { status: "pending", kind: WAKE })).toMatchObject([
          { dueAt: 45 * MINUTE, text: "look at the portfolio", provenance: "self" },
        ]);

        yield* TestClock.adjust(44 * MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(1);
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.trigger).toMatchObject({ kind: WAKE, provenance: "self" });
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain("look at the portfolio");
        expect(rig.brain.inputs).toHaveLength(2);
      }),
    ));
});
