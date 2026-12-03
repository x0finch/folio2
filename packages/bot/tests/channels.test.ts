import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Capability, type NewMessage, WAKE } from "../src";
import {
  CHANNELS,
  type Channel,
  type ChannelPort,
  channels,
  SEND_TO_CHANNEL,
} from "../src/capabilities/channels";
import { quietHours } from "../src/capabilities/quiet-hours";
import { describeTask, schedule, WAKE_ME } from "../src/capabilities/schedule";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

const TITLE = "Your channels";
const NOON = 12 * HOUR;

const TELEGRAM: Channel = {
  id: "telegram",
  description: "Telegram, your owner's own chat",
  receives: true,
  isDefault: true,
};
const EMAIL: Channel = {
  id: "email",
  description: "email to your owner's own address",
  receives: false,
  isDefault: false,
};

/** The host's side: what is connected now. Sending is the transport's job in these tests. */
const portOf = (connected: Array<Channel>): ChannelPort => ({
  list: () => Effect.succeed(connected),
  send: () => Effect.succeed("delivered"),
});

/** Speaks unprompted to any destination, the way a host capability could, past the tool's checks. */
const speaker: Capability = {
  name: "speaker",
  tools: (tools, ctx) => [
    ...tools,
    {
      name: "say_to",
      description: "sends a message",
      parameters: {},
      execute: (args) => Effect.sync(() => ctx.draft.send(args as NewMessage).id),
    },
  ],
};

const calling =
  (...calls: ReadonlyArray<readonly [string, unknown]>) =>
  (told: Array<unknown>) =>
  (input: Parameters<typeof callTool>[0]) =>
    Effect.gen(function* () {
      for (const [name, args] of calls) told.push(yield* callTool(input, name, args));
      return SILENT;
    });

const section = (rig: ReturnType<typeof makeRig>) =>
  rig.brain.inputs.at(-1)?.picture.find((part) => part.title === TITLE)?.body;

const wake = (id: string) => ({ id, provenance: "self" as const, kind: WAKE, text: "check" });

describe("it knows where it can reach its owner", () => {
  it("names the connected channels in the picture and in the channels tool, never a secret", () =>
    run(
      Effect.gen(function* () {
        const connected: Array<Channel> = [];
        const rig = makeRig([channels({ port: portOf(connected), connectHint: "Settings." })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(section(rig)).toBe(
          "Your owner has connected no channel outside this conversation, so you reach them only here. Settings.",
        );
        connected.push(TELEGRAM, EMAIL);
        const told: Array<unknown> = [];
        rig.brain.script(calling([CHANNELS, {}])(told));
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        expect(section(rig)?.split("\n")).toEqual([
          "Places outside this conversation where you can reach your owner, with send_to_channel:",
          "- telegram: Telegram, your owner's own chat; your owner can also write to you from it (default)",
          "- email: email to your owner's own address; send only",
        ]);
        expect(told[0]).toMatchObject({
          channels: [
            { id: "telegram", can_receive: true, default: true },
            { id: "email", can_receive: false, default: false },
          ],
          sent_in_last_24h: 0,
          limit_per_24h: 20,
          recent: [],
        });
      }),
    ));

  it("sends to the default channel, or the one named; an unknown one queues nothing", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([EMAIL, TELEGRAM]) })]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const told: Array<unknown> = [];
        rig.brain.script(
          calling(
            [SEND_TO_CHANNEL, { text: "to the default" }],
            [SEND_TO_CHANNEL, { text: "by mail", channel: "email" }],
            [SEND_TO_CHANNEL, { text: "by text", channel: "sms" }],
          )(told),
        );
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        expect(rig.transport.delivered().map((m) => [m.to, m.text])).toEqual([
          ["telegram", "to the default"],
          ["email", "by mail"],
        ]);
        expect(told[2]).toEqual({
          failed:
            'there is no channel "sms"; your owner\'s channels are email, telegram. Nothing was sent.',
        });
      }),
    ));

  it("with no channel connected, a send is refused and nothing is queued", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([]) })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const told: Array<unknown> = [];
        rig.brain.script(calling([SEND_TO_CHANNEL, { text: "hello" }])(told));
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        expect(told[0]).toMatchObject({ failed: expect.stringContaining("Nothing was sent.") });
        expect(yield* rig.store.messages(OWNER)).toEqual([]);
      }),
    ));
});

describe("it does not flood its owner's channels", () => {
  it("stops at the per-run limit and at the day's limit, saying so", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([
          channels({ port: portOf([TELEGRAM]), maxPerRun: 2, maxPerDay: 3 }),
          speaker,
        ]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const first: Array<unknown> = [];
        rig.brain.script(
          calling(
            [SEND_TO_CHANNEL, { text: "one" }],
            [SEND_TO_CHANNEL, { text: "two" }],
            [SEND_TO_CHANNEL, { text: "three" }],
          )(first),
        );
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        expect(first[2]).toEqual({
          failed:
            "this run has queued its 2 channel messages; put the rest together in one. Nothing was sent.",
        });
        const second: Array<unknown> = [];
        rig.brain.script(
          calling([SEND_TO_CHANNEL, { text: "four" }], [SEND_TO_CHANNEL, { text: "five" }])(second),
        );
        yield* bot.receive(wake("w2"));
        yield* bot.drain;
        expect(second[1]).toEqual({
          failed:
            "3 channel messages have gone out in the last 24 hours, the most there may be; wait, or tell your owner here. Nothing was sent.",
        });
        // Past the tool, the delivery itself holds the line.
        rig.brain.script(calling(["say_to", { text: "six", to: "telegram" }])([]));
        yield* bot.receive(wake("w3"));
        yield* bot.drain;
        const six = (yield* rig.store.messages(OWNER)).find((m) => m.text === "six");
        expect(six).toMatchObject({
          status: "dropped",
          reason: "limit of 3 channel messages in 24 hours reached",
        });
        expect(rig.transport.delivered().map((m) => m.text)).toEqual(["one", "two", "four"]);
        // An answer to what the owner wrote there is never held back by the limit.
        rig.brain.script(say("Here you go."));
        yield* bot.receive({ id: "t1", provenance: "owner", text: "and now?", source: "telegram" });
        yield* bot.drain;
        expect(rig.transport.delivered().at(-1)).toMatchObject({
          to: "telegram",
          text: "Here you go.",
        });
        // A day later the window has moved on.
        yield* TestClock.adjust(24 * HOUR);
        rig.brain.script(calling([SEND_TO_CHANNEL, { text: "seven" }])([]));
        yield* bot.receive(wake("w4"));
        yield* bot.drain;
        expect(rig.transport.delivered().at(-1)?.text).toBe("seven");
      }),
    ));

  it("holds an unprompted channel message through the night unless urgent", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([TELEGRAM]) }), quietHours()]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(11 * HOUR);
        rig.brain.script(
          calling(
            [SEND_TO_CHANNEL, { text: "can wait" }],
            [SEND_TO_CHANNEL, { text: "cannot wait", urgent: true }],
          )([]),
        );
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        expect(rig.transport.delivered().map((m) => m.text)).toEqual(["cannot wait"]);
        yield* TestClock.adjust(8 * HOUR);
        yield* bot.flush;
        expect(rig.transport.delivered().map((m) => m.text)).toEqual(["cannot wait", "can wait"]);
      }),
    ));
});

describe("what is said in private stays in the app", () => {
  it("a private run cannot reach a channel", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([TELEGRAM]) }), speaker]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(calling(["say_to", { text: "psst", to: "telegram" }])([]));
        yield* bot.receive({ id: "p1", provenance: "owner", text: "between us", private: true });
        yield* bot.drain;
        const tools = rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name) ?? [];
        expect(tools).not.toContain(SEND_TO_CHANNEL);
        expect(tools).not.toContain(CHANNELS);
        expect(section(rig)).toBeUndefined();
        expect((yield* rig.store.messages(OWNER)).find((m) => m.text === "psst")).toMatchObject({
          status: "dropped",
          reason: "a private exchange never leaves the app",
        });
        expect(rig.transport.attempts.map((m) => m.text)).not.toContain("psst");
      }),
    ));
});

describe("it answers where it was asked", () => {
  it("answers a message where it came from, and says so in the picture", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([TELEGRAM]) }), quietHours()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        // Midnight: a reply is never held for the night.
        rig.brain.script(say("Here is your answer."));
        yield* bot.receive({
          id: "t1",
          provenance: "owner",
          text: "how am I doing?",
          source: "telegram",
        });
        yield* bot.drain;
        expect(section(rig)?.split("\n").at(-1)).toBe(
          "Your owner wrote this through telegram (Telegram, your owner's own chat): your final text goes back there.",
        );
        expect(rig.transport.delivered()).toMatchObject([
          { to: "telegram", text: "Here is your answer.", reply: true },
        ]);
      }),
    ));

  it("a refused send is failed with its reason, and the next run reads it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([channels({ port: portOf([TELEGRAM]) })]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.transport.respond({ result: "fatal", reason: "telegram refused: chat not found" });
        rig.brain.script(calling([SEND_TO_CHANNEL, { text: "the summary" }])([]));
        yield* bot.receive(wake("w1"));
        yield* bot.drain;
        const [sent] = (yield* rig.store.messages(OWNER)).filter((m) => m.to === "telegram");
        expect(sent).toMatchObject({
          status: "failed",
          reason: "telegram refused: chat not found",
        });
        expect(rig.transport.attempts).toHaveLength(1);
        yield* TestClock.adjust(HOUR);
        const told: Array<unknown> = [];
        rig.brain.script(calling([CHANNELS, {}])(told));
        yield* bot.receive(wake("w2"));
        yield* bot.drain;
        expect(section(rig)?.split("\n").slice(-2)).toEqual([
          "Channel messages that did not arrive:",
          "- [1 h ago] to telegram: failed (telegram refused: chat not found)",
        ]);
        expect(told[0]).toMatchObject({
          recent: [
            {
              to: "telegram",
              status: "failed",
              reason: "telegram refused: chat not found",
              text: "the summary",
            },
          ],
        });
      }),
    ));
});

describe("a task delivers where it was asked to", () => {
  const TASK_DUE = 30 * MINUTE;

  /** Sets a task in a first run, fires it, and answers it with `answer`. */
  const fire = (connected: Array<Channel>, args: Record<string, unknown>, from?: string) =>
    Effect.gen(function* () {
      const port = portOf(connected);
      const rig = makeRig([channels({ port }), schedule({ channels: port.list })]);
      yield* TestClock.adjust(NOON);
      const bot = yield* rig.boot();
      yield* bot.drain;
      const told: Array<unknown> = [];
      rig.brain.script(calling([WAKE_ME, { in_minutes: 30, note: "the report", ...args }])(told));
      yield* bot.receive({
        id: "ask",
        provenance: "owner",
        text: "send me the report",
        ...(from !== undefined && { source: from }),
      });
      yield* bot.drain;
      const [task] = (yield* rig.store.events(OWNER, { status: "pending", kind: WAKE }))
        .filter((event) => (event.payload as { routine?: boolean }).routine !== true)
        .map(describeTask);
      yield* TestClock.adjust(TASK_DUE);
      rig.brain.script(say("Here is the report."));
      yield* bot.drain;
      const delivered = (yield* rig.store.messages(OWNER)).filter(
        (m) => m.text === "Here is the report.",
      );
      return {
        told,
        task,
        delivered,
        instruction: rig.brain.inputs.at(-1)?.trigger.instruction ?? "",
      };
    });

  it("sends the woken run's final text to the channel it names, once, and says so to the model", () =>
    run(
      Effect.gen(function* () {
        const out = yield* fire([TELEGRAM, EMAIL], { channel: "email" });
        expect(out.told[0]).toMatchObject({ delivers_to: "email" });
        expect(out.task?.channel).toBe("email");
        expect(out.delivered.map((m) => m.to)).toEqual(["email"]);
        expect(out.instruction).toContain(
          "Your final answer will be sent to email (email to your owner's own address); do not also send it with send_to_channel.",
        );
      }),
    ));

  it("reads default at the time it fires", () =>
    run(
      Effect.gen(function* () {
        const out = yield* fire([TELEGRAM, EMAIL], { channel: "default" });
        expect(out.task?.channel).toBe("default");
        expect(out.delivered.map((m) => m.to)).toEqual(["telegram"]);
      }),
    ));

  it("defaults to the channel the owner asked from", () =>
    run(
      Effect.gen(function* () {
        const out = yield* fire([TELEGRAM, EMAIL], {}, "telegram");
        expect(out.task?.channel).toBe("telegram");
        expect(out.delivered.map((m) => m.to)).toEqual(["telegram"]);
      }),
    ));

  it("refuses a channel that is not connected", () =>
    run(
      Effect.gen(function* () {
        const out = yield* fire([TELEGRAM], { channel: "email" });
        expect(out.told[0]).toEqual({ failed: expect.stringContaining('no channel "email"') });
      }),
    ));

  it("falls back to the conversation when the channel is gone, and tells the model", () =>
    run(
      Effect.gen(function* () {
        const connected = [TELEGRAM, EMAIL];
        const port = portOf(connected);
        const rig = makeRig([channels({ port }), schedule({ channels: port.list })]);
        yield* TestClock.adjust(NOON);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(
          calling([WAKE_ME, { in_minutes: 30, note: "the report", channel: "email" }])([]),
        );
        yield* bot.receive({ id: "ask", provenance: "owner", text: "mail me the report" });
        yield* bot.drain;
        connected.pop();
        yield* TestClock.adjust(TASK_DUE);
        rig.brain.script(say("Here is the report."));
        yield* bot.drain;
        const sent = (yield* rig.store.messages(OWNER)).filter(
          (m) => m.text === "Here is the report.",
        );
        expect(sent.map((m) => m.to)).toEqual(["conversation"]);
        expect(rig.brain.inputs.at(-1)?.trigger.instruction).toContain(
          "This task was set to deliver to email, which is no longer connected: your final answer goes to the in-app conversation instead. Tell your owner.",
        );
      }),
    ));
});
