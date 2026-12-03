import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Capability, type NewMessage, WAKE } from "../src";
import { quietHours } from "../src/capabilities/quiet-hours";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

/** The test clock starts at 1970-01-01T00:00Z, a Thursday: midnight in UTC, 09:00 in Tokyo. */
const NOON = 12 * HOUR;

/** Lets a run speak unprompted, the way a host's own capability would. */
const speaker: Capability = {
  name: "speaker",
  tools: (tools, ctx) => [
    ...tools,
    {
      name: "say_to_owner",
      description: "sends an unprompted message",
      parameters: {},
      execute: (args) => Effect.sync(() => ctx.draft.send(args as NewMessage).id),
    },
  ],
};

const speak =
  (...messages: ReadonlyArray<string | NewMessage>) =>
  (input: Parameters<typeof callTool>[0]) =>
    Effect.gen(function* () {
      for (const message of messages)
        yield* callTool(
          input,
          "say_to_owner",
          typeof message === "string" ? { text: message } : message,
        );
      return SILENT;
    });

const RULE = [
  "You can wake and check on things at any hour, but your owner hears nothing unprompted during quiet hours: a message that does not answer them waits until 07:00, unless you mark it urgent (notify with urgent).",
  "Urgent is only for what your owner asked to hear at once whatever the hour, or must act on before morning; never for news, a routine report or something that can wait. At most 1 urgent message a night breaks through; later ones wait for the morning.",
  "What your owner told you decides beyond that: if they said not to be woken, mark nothing urgent; if they asked to be told at any hour, it is urgent. A report they asked for at a set time comes at that time.",
].join(" ");

const texts = (rig: ReturnType<typeof makeRig>) =>
  rig.transport.delivered().map((message) => message.text);

/** Boots at noon so the first run is over before any night begins. */
const bootAtNoon = (rig: ReturnType<typeof makeRig>) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(NOON);
    const bot = yield* rig.boot();
    yield* bot.drain;
    return bot;
  });

describe("it respects its owner's night", () => {
  it("introduces itself at once when switched on at night: the owner is there to read it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours()]);
        rig.brain.script(say("Hello, I am your portfolio bot."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(texts(rig)).toEqual(["Hello, I am your portfolio bot."]);
      }),
    ));

  it("wakes and looks at the hour it set, in the middle of the night", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours()]);
        const bot = yield* bootAtNoon(rig);
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 26 * HOUR });
        yield* bot.receive({ id: "x1", kind: "digest", provenance: "self", dueAt: 27 * HOUR });
        yield* TestClock.adjust(14 * HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual(["first-run", WAKE]);
        expect((yield* bot.pending).map((event) => event.dueAt)).toEqual([27 * HOUR]);
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual([
          "first-run",
          WAKE,
          "digest",
        ]);
      }),
    ));

  it("runs a wake-up due in the evening before the quiet hours start", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours()]);
        const bot = yield* bootAtNoon(rig);
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 21 * HOUR });
        yield* TestClock.adjust(9 * HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
      }),
    ));

  it("keeps quiet hours that do not cross midnight", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours({ start: "13:00", end: "15:00" }), speaker]);
        const bot = yield* bootAtNoon(rig);
        rig.brain.script(speak("held"), speak("at once"));
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 14 * HOUR });
        yield* TestClock.adjust(2 * HOUR);
        yield* bot.drain;
        expect(rig.brain.inputs).toHaveLength(2);
        expect(texts(rig)).toEqual([]);
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["held"]);
        yield* bot.receive({ id: "w2", kind: WAKE, provenance: "self", dueAt: 23 * HOUR });
        yield* TestClock.adjust(8 * HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["held", "at once"]);
      }),
    ));

  it("answers its owner at once, even at night", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours()]);
        const bot = yield* bootAtNoon(rig);
        yield* TestClock.adjust(14 * HOUR);
        rig.brain.script(say("Still up. You are worth 1234 USD."));
        yield* bot.receive({ id: "m1", provenance: "owner", text: "net worth?" });
        yield* bot.drain;
        expect(texts(rig)).toEqual(["Still up. You are worth 1234 USD."]);
      }),
    ));

  it("holds what it says unprompted at night until morning, without thinking twice", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours(), speaker]);
        const bot = yield* bootAtNoon(rig);
        yield* TestClock.adjust(11 * HOUR);
        rig.brain.script((input) =>
          Effect.as(callTool(input, "say_to_owner", { text: "ETH is moving" }), {
            ...SILENT,
            text: "On it.",
          }),
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "watch ETH tonight" });
        yield* bot.drain;
        expect(texts(rig)).toEqual(["On it."]);
        yield* TestClock.adjust(7 * HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["On it."]);
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["On it.", "ETH is moving"]);
        expect(rig.brain.inputs).toHaveLength(2);
      }),
    ));

  it("drops unprompted messages beyond the daily cap, and still replies", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours({ maxProactivePerDay: 2 }), speaker]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        rig.brain.script(speak("one", "two", "three"), say("Here."), speak("a new day"));
        yield* bot.drain;
        expect(texts(rig)).toEqual(["one", "two"]);
        expect(yield* rig.store.messages(OWNER, { status: "dropped" })).toMatchObject([
          { text: "three", reason: "daily limit of 2 unprompted messages reached" },
        ]);
        yield* bot.receive({ id: "m1", provenance: "owner", text: "you there?" });
        yield* bot.drain;
        expect(texts(rig)).toEqual(["one", "two", "Here."]);
        yield* TestClock.adjust(24 * HOUR);
        yield* bot.receive({ id: "m2", provenance: "owner", text: "anything?" });
        yield* bot.drain;
        expect(texts(rig).at(-1)).toBe("a new day");
      }),
    ));

  it("wakes its owner at night for what cannot wait, and for what the system must say", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours(), speaker]);
        const bot = yield* bootAtNoon(rig);
        rig.brain.script(
          speak(
            { text: "ETH long is 2% from liquidation", urgent: true },
            { text: "funding flipped" },
            { text: "I need your approval", system: true },
          ),
        );
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 26 * HOUR });
        yield* TestClock.adjust(14 * HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["ETH long is 2% from liquidation", "I need your approval"]);
        expect(rig.transport.delivered().at(0)).toMatchObject({ urgent: true, reply: false });
        yield* TestClock.adjust(5 * HOUR);
        yield* bot.drain;
        expect(texts(rig).at(-1)).toBe("funding flipped");
      }),
    ));

  it("lets one urgent message a night through and holds the next until morning", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours(), speaker]);
        const bot = yield* bootAtNoon(rig);
        rig.brain.script(
          speak({ text: "BTC fell 12% today", urgent: true }),
          speak({ text: "BTC fell another 5%", urgent: true }),
          speak({ text: "BTC fell again", urgent: true }),
        );
        // 02:00 and 03:00 on the first night, then 23:00 on the next.
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self", dueAt: 26 * HOUR });
        yield* bot.receive({ id: "w2", kind: WAKE, provenance: "self", dueAt: 27 * HOUR });
        yield* TestClock.adjust(14 * HOUR);
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["BTC fell 12% today"]);
        yield* TestClock.adjust(4 * HOUR);
        yield* bot.drain;
        expect(texts(rig)).toEqual(["BTC fell 12% today", "BTC fell another 5%"]);
        yield* bot.receive({ id: "w3", kind: WAKE, provenance: "self", dueAt: 47 * HOUR });
        yield* TestClock.adjust(16 * HOUR);
        yield* bot.drain;
        expect(texts(rig).at(-1)).toBe("BTC fell again");
      }),
    ));

  it("counts an urgent message toward the daily cap, but never drops one", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours({ maxProactivePerDay: 2 }), speaker]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        rig.brain.script(
          speak("one", { text: "act now", urgent: true }, "three"),
          speak({ text: "act again", urgent: true }),
        );
        yield* bot.drain;
        expect(texts(rig)).toEqual(["one", "act now"]);
        expect(yield* rig.store.messages(OWNER, { status: "dropped" })).toMatchObject([
          { text: "three" },
        ]);
        yield* bot.receive({ id: "w1", kind: WAKE, provenance: "self" });
        yield* bot.drain;
        expect(texts(rig)).toEqual(["one", "act now", "act again"]);
      }),
    ));

  it("starts every run knowing its owner's local time, in their zone", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([quietHours({ timeZone: "Asia/Tokyo" })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.picture).toContainEqual({
          title: "Your owner's local time",
          body: `Thursday, 1970-01-01 09:00 (Asia/Tokyo). It is not quiet hours now (they are 22:00-07:00). ${RULE}`,
        });
        yield* TestClock.adjust(16 * HOUR);
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hi" });
        yield* bot.drain;
        const body = rig.brain.inputs
          .at(-1)
          ?.picture.find((section) => section.title === "Your owner's local time")?.body;
        expect(body).toBe(
          `Friday, 1970-01-02 01:00 (Asia/Tokyo). It is quiet hours now (22:00-07:00). ${RULE}`,
        );
      }),
    ));
});
