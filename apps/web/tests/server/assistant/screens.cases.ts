import {
  DEFINE_SERIES,
  OWNER_EDITS_NAMESPACE,
  OWNER_EDITS_SECTION_TITLE,
  RECORD_POINTS,
  REMOVALS_KEY,
} from "@folio/bot/capabilities";
import {
  callTool,
  makeScriptedBrain,
  type Script,
  say,
  scriptedBrainLayer,
} from "@folio/bot/testing";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_EXPORT_FORMAT,
  handleResetAssistant,
  handleSetAssistantName,
  handleStopAssistant,
  ResetAssistantInput,
} from "@/lib/server/assistant/control";
import { handleGetConversation, handleSendMessage } from "@/lib/server/assistant/conversation";
import { handleGetFiles } from "@/lib/server/assistant/files";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import { NAME_SECTION_TITLE, SET_NAME } from "@/lib/server/assistant/identity";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import { handleSetDefaultModel } from "@/lib/server/assistant/models";
import {
  handleDismissPin,
  handleGetPins,
  OVERVIEW_PIN,
  PIN,
  PINS_NAMESPACE,
  UNPIN,
} from "@/lib/server/assistant/pins";
import { handleGetSeries } from "@/lib/server/assistant/series";
import { handleGetAssistantStatus, handleSetTimeZone } from "@/lib/server/assistant/settings";
import { assistantHost, attachAssistant } from "@/lib/server/platform/assistant";
import { Route as EventsRoute } from "@/routes/api/assistant-events";
import { Route as ExportRoute } from "@/routes/api/assistant-export";
import { sql } from "../_kit/database";
import { json, stubOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { appRequest, type SignedIn, signUp } from "../_kit/session";

describe("assistant/screens", () => {
  // What the owner's screens are built on: the thread's run lines, stop, reset, the export, the
  // name and the pins, through the production host and store with only the model scripted.

  const ANTHROPIC_KEY = "sk-ant-api03-screens-secret-4k2j";
  const DEFAULT = "anthropic:claude-test";

  const scripted = makeScriptedBrain();
  const tick = () => Effect.runPromise(assistantHost().tick);

  const middayZone = (): string => {
    const offset = 12 - new Date().getUTCHours();
    if (offset === 0) return "Etc/GMT";
    return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  };

  type Handler = (ctx: { request: Request }) => Promise<Response>;
  const handler = (route: unknown): Handler =>
    (route as { options: { server: { handlers: Record<string, Handler> } } }).options.server
      .handlers.GET as Handler;

  let owner: SignedIn;
  let other: SignedIn;
  beforeEach(async () => {
    await sql("DELETE FROM model_keys");
    await sql("DELETE FROM assistant_settings");
    owner = await signUp("screens-owner@example.test");
    other = await signUp("screens-other@example.test");
    attachAssistant(makeAssistantHost(scriptedBrainLayer(scripted)));
  });
  afterEach(() => vi.restoreAllMocks());

  const setUp = async (user = owner.userId) => {
    stubOutbound([
      [
        "api.anthropic.com/v1/models",
        () =>
          json({
            data: [{ id: "claude-test", display_name: "Claude Test", created_at: "2026-01-01" }],
            has_more: false,
          }),
      ],
    ]);
    await call(user, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
    await call(user, handleSetDefaultModel({ ref: DEFAULT }));
    await call(user, handleSetTimeZone({ timeZone: middayZone() }));
  };

  const introduced = async (user = owner.userId) => {
    await setUp(user);
    scripted.script(say("Hi."));
    await tick();
  };

  const thread = async (user = owner.userId) =>
    (await call(user, handleGetConversation({ limit: 50 }))).items;

  const runs = async (user = owner.userId) =>
    (await thread(user)).flatMap((item) => (item.kind === "run" ? [item] : []));

  /** A run that calls each tool in turn, then says `text`. */
  const using =
    (calls: ReadonlyArray<readonly [string, unknown?]>, text = "", summary = ""): Script =>
    (input) =>
      Effect.gen(function* () {
        for (const [name, args] of calls) yield* callTool(input, name, args ?? {});
        return { text, usage: { inputTokens: 0, outputTokens: 0 }, summary };
      });

  describe("what a run did, in the thread", () => {
    it("shows each tool call with what it asked and got, between the letter and the reply", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Note that I report in EUR." }));
      scripted.script(
        using([["write_file", { path: "memory/MEMORY.md", content: "Reports in EUR." }]], "Noted."),
      );
      await tick();

      const items = await thread();
      expect(items.map((item) => item.kind)).toEqual(["message", "letter", "run", "message"]);
      const [run] = await runs();
      expect(run).toMatchObject({ trigger: "message", self: false, status: "ok", said: 1 });
      expect(run?.calls).toHaveLength(1);
      expect(run?.calls[0]).toMatchObject({ name: "write_file", ok: true });
      expect(JSON.parse(run?.calls[0]?.args ?? "null")).toMatchObject({
        content: "Reports in EUR.",
      });
      expect(run?.calls[0]?.result).not.toBeNull();
    });

    it("heads the exchange with the topic the assistant named, above the letter", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Should I rebalance?" }));
      scripted.script(() =>
        Effect.succeed({
          text: "Not yet.",
          usage: { inputTokens: 0, outputTokens: 0 },
          summary: "Advised to wait.",
          topic: "Rebalancing",
        }),
      );
      await tick();
      const items = await thread();
      expect(items.slice(-3).map((item) => [item.kind, "text" in item && item.text])).toEqual([
        ["topic", "Rebalancing"],
        ["letter", "Should I rebalance?"],
        ["message", "Not yet."],
      ]);
    });

    it("a run it started itself shows even when it said nothing, with its note", async () => {
      await setUp();
      scripted.script(using([["get_overview"]], "", "Nothing worth saying yet."));
      await tick();
      expect(await runs()).toMatchObject([
        {
          trigger: "first-run",
          self: true,
          said: 0,
          note: "Nothing worth saying yet.",
          calls: [{ name: "get_overview", ok: true }],
        },
      ]);
    });

    it("a reply that used no tool is just the reply", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Hello?" }));
      scripted.script(say("Hello."));
      await tick();
      expect(await runs()).toEqual([]);
    });

    it("a private run keeps which tools it used, never what they were given or gave back", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Just between us", private: true }));
      scripted.script(using([["get_overview"]], "Sure."));
      await tick();
      const [run] = await runs();
      expect(run).toMatchObject({ private: true, note: null });
      expect(run?.calls).toEqual([{ name: "get_overview", ok: true, args: null, result: null }]);
    });
  });

  describe("stop", () => {
    it("ends the run in progress: its letter is not answered, and the next one is", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Take your time" }));
      let started = false;
      scripted.script(() =>
        Effect.suspend(() => {
          started = true;
          return Effect.never;
        }),
      );
      const ticking = tick();
      await vi.waitFor(() => expect(started).toBe(true));
      expect((await call(owner.userId, handleGetAssistantStatus())).working).toBe(true);

      expect(await call(owner.userId, handleStopAssistant())).toEqual({ stopped: true });
      await ticking;
      expect((await call(owner.userId, handleGetAssistantStatus())).working).toBe(false);
      const letter = (await thread()).find((item) => item.kind === "letter");
      expect(letter?.status).not.toBe("pending");

      await call(owner.userId, handleSendMessage({ text: "Still there?" }));
      scripted.script(say("Yes."));
      await tick();
      expect((await thread()).at(-1)).toMatchObject({ kind: "message", text: "Yes." });
    });

    it("with nothing running, stops nothing", async () => {
      await introduced();
      expect(await call(owner.userId, handleStopAssistant())).toEqual({ stopped: false });
    });
  });

  describe("reset", () => {
    it("forgets everything it kept for its owner, keeps keys, settings and name, and introduces itself again", async () => {
      await introduced();
      await introduced(other.userId);
      await call(owner.userId, handleSetAssistantName({ name: "Ada" }));
      await call(owner.userId, handleSendMessage({ text: "Remember EUR" }));
      scripted.script(
        using(
          [
            ["write_file", { path: "memory/MEMORY.md", content: "Reports in EUR." }],
            [PIN, { place: "overview", text: "Rebalance soon", why: "Drift." }],
            [
              DEFINE_SERIES,
              { name: "fear-greed", unit: "points", description: "The index.", source: "a page" },
            ],
            [RECORD_POINTS, { series: "fear-greed", source: "a page", points: [{ value: 40 }] }],
          ],
          "Done.",
        ),
      );
      await tick();
      expect(await call(owner.userId, handleGetFiles())).toHaveLength(1);

      // Only an explicit yes reaches the handler.
      expect(ResetAssistantInput.safeParse({}).success).toBe(false);
      expect(ResetAssistantInput.safeParse({ confirm: false }).success).toBe(false);

      await call(owner.userId, handleResetAssistant({ confirm: true }));
      expect(await call(owner.userId, handleGetFiles())).toEqual([]);
      expect(await call(owner.userId, handleGetPins())).toEqual([]);
      expect(await call(owner.userId, handleGetSeries())).toEqual([]);
      expect(await thread()).toEqual([]);
      const status = await call(owner.userId, handleGetAssistantStatus());
      expect(status).toMatchObject({ state: "active", name: "Ada", defaultModel: DEFAULT });
      expect(await sql("SELECT provider FROM model_keys WHERE user_id = ?", owner.userId)).toEqual([
        { provider: "anthropic" },
      ]);
      // The other owner's assistant is untouched.
      expect((await thread(other.userId)).map((item) => item.kind)).toEqual(["message"]);

      scripted.script(say("Hello again, I'm Ada."));
      await tick();
      expect((await thread()).map((item) => item.kind === "message" && item.text)).toEqual([
        "Hello again, I'm Ada.",
      ]);
    });
  });

  describe("export", () => {
    const exportGet = () => handler(ExportRoute);

    it("needs a login", async () => {
      expect((await exportGet()({ request: appRequest("/api/assistant-export") })).status).toBe(
        401,
      );
    });

    it("is one file with everything it keeps for its owner, and never a key", async () => {
      await introduced();
      await introduced(other.userId);
      await call(owner.userId, handleSendMessage({ text: "Remember EUR" }));
      scripted.script(
        using(
          [
            ["write_file", { path: "memory/MEMORY.md", content: "Reports in EUR." }],
            [
              DEFINE_SERIES,
              { name: "fear-greed", unit: "points", description: "The index.", source: "a page" },
            ],
            [RECORD_POINTS, { series: "fear-greed", source: "a page", points: [{ value: 40 }] }],
          ],
          "Noted.",
        ),
      );
      await tick();

      const res = await exportGet()({ request: appRequest("/api/assistant-export", {}, owner) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain("attachment");
      const text = await res.text();
      const file = JSON.parse(text);
      expect(file).toMatchObject({ format: ASSISTANT_EXPORT_FORMAT, version: 2 });
      expect(file.files).toEqual([
        expect.objectContaining({ path: "memory/MEMORY.md", content: "Reports in EUR." }),
      ]);
      expect(file.messages.map((message: { text: string }) => message.text)).toEqual([
        "Hi.",
        "Noted.",
      ]);
      expect(file.series).toEqual([
        expect.objectContaining({
          name: "fear-greed",
          unit: "points",
          points: [expect.objectContaining({ value: 40 })],
        }),
      ]);
      expect(file.runs.length).toBeGreaterThanOrEqual(2);
      expect(file.settings).toMatchObject({ defaultModel: DEFAULT });
      expect(text).not.toContain(ANTHROPIC_KEY);
      expect(text).not.toContain(other.userId);
    });
  });

  describe("its name", () => {
    it("is the owner's to give, in Settings or in the chat, and every run knows it", async () => {
      await setUp();
      scripted.script(say("Hi, what should I be called?"));
      await tick();
      const unnamed = scripted.inputs.at(-1);
      expect(JSON.stringify(unnamed?.picture)).toContain(NAME_SECTION_TITLE);
      expect(JSON.stringify(unnamed?.picture)).toContain("You have no name yet");

      await call(owner.userId, handleSendMessage({ text: "Call yourself Ada" }));
      scripted.script(using([[SET_NAME, { name: "  Ada " }]], "Ada it is."));
      await tick();
      expect((await call(owner.userId, handleGetAssistantStatus())).name).toBe("Ada");

      await call(owner.userId, handleSendMessage({ text: "Who are you?" }));
      scripted.script(say("Ada."));
      await tick();
      expect(JSON.stringify(scripted.inputs.at(-1)?.picture)).toContain("The user calls you Ada");

      await call(owner.userId, handleSetAssistantName({ name: "" }));
      expect((await call(owner.userId, handleGetAssistantStatus())).name).toBeNull();
    });

    it("refuses a name that is not one short line", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Name yourself" }));
      scripted.script(using([[SET_NAME, { name: "x".repeat(41) }]], "Hm."));
      await tick();
      const [run] = await runs();
      expect(run?.calls[0]).toMatchObject({ name: SET_NAME, ok: false });
      expect((await call(owner.userId, handleGetAssistantStatus())).name).toBeNull();
    });
  });

  describe("pins", () => {
    const pinRun = (args: Record<string, unknown>) => using([[PIN, args]], "Pinned.");

    it("puts words on the overview and beside a holding, until a date, with why", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Pin something" }));
      scripted.script(
        using([
          [
            PIN,
            { place: "overview", text: "Cash is idle", why: "Most of it sits in USDC.", days: 3 },
          ],
          [
            PIN,
            {
              place: "holding",
              token_id: "tok-eth",
              symbol: "ETH",
              text: "Mostly staked",
              why: "Lido.",
            },
          ],
        ]),
      );
      await tick();
      const pins = await call(owner.userId, handleGetPins());
      expect(pins).toMatchObject([
        {
          key: OVERVIEW_PIN,
          place: "overview",
          text: "Cash is idle",
          why: "Most of it sits in USDC.",
        },
        {
          key: "holding:tok-eth",
          place: "holding",
          tokenId: "tok-eth",
          symbol: "ETH",
          text: "Mostly staked",
        },
      ]);
      const [overview] = pins;
      expect((overview?.until ?? 0) - (overview?.at ?? 0)).toBe(3 * 24 * 60 * 60 * 1000);
      expect(await call(other.userId, handleGetPins())).toEqual([]);
    });

    it("refuses a figure: a pin is words", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Pin it" }));
      scripted.script(pinRun({ place: "overview", text: "Up 12% this week", why: "Rally." }));
      await tick();
      const [run] = await runs();
      expect(run?.calls[0]).toMatchObject({ name: PIN, ok: false });
      expect(run?.calls[0]?.result).toContain("words, not figures");
      expect(await call(owner.userId, handleGetPins())).toEqual([]);
    });

    it("comes down when the assistant unpins it", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Pin it" }));
      scripted.script(
        pinRun({ place: "overview", text: "Watch the stablecoins", why: "Depeg talk." }),
      );
      await tick();
      await call(owner.userId, handleSendMessage({ text: "Take it down" }));
      scripted.script(using([[UNPIN, { place: "overview" }]], "Done."));
      await tick();
      expect(await call(owner.userId, handleGetPins())).toEqual([]);
    });

    it("the owner dismisses one, and the next run is told so it does not put it back", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Pin it" }));
      scripted.script(
        pinRun({ place: "overview", text: "Watch the stablecoins", why: "Depeg talk." }),
      );
      await tick();
      await call(owner.userId, handleDismissPin({ key: OVERVIEW_PIN }));
      expect(await call(owner.userId, handleGetPins())).toEqual([]);
      const [note] = await sql<{ body: string }>(
        "SELECT body FROM assistant_docs WHERE user_id = ? AND namespace = ? AND key = ?",
        owner.userId,
        OWNER_EDITS_NAMESPACE,
        REMOVALS_KEY,
      );
      expect(note?.body).toContain(PINS_NAMESPACE);
      await call(owner.userId, handleSendMessage({ text: "Anything new?" }));
      scripted.script(say("No."));
      await tick();
      const told = scripted.inputs
        .at(-1)
        ?.picture.find((section) => section.title === OWNER_EDITS_SECTION_TITLE)?.body;
      expect(told).toContain(
        'took down your pin on the Overview: "Watch the stablecoins". Do not pin it again unless they ask.',
      );
      // Another owner's dismissal reaches nothing of this one's.
      await call(other.userId, handleDismissPin({ key: OVERVIEW_PIN }));
    });

    it("an expired pin is gone", async () => {
      await introduced();
      await call(owner.userId, handleSendMessage({ text: "Pin it" }));
      scripted.script(
        pinRun({ place: "overview", text: "Short lived", why: "Test.", days: 0.001 }),
      );
      await tick();
      expect(await call(owner.userId, handleGetPins())).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60 * 1000 });
      try {
        expect(await call(owner.userId, handleGetPins())).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("the live stream", () => {
    const eventsGet = () => handler(EventsRoute);

    it("needs a login", async () => {
      expect((await eventsGet()({ request: appRequest("/api/assistant-events") })).status).toBe(
        401,
      );
    });

    it("has nothing to say for an assistant that cannot run", async () => {
      const res = await eventsGet()({ request: appRequest("/api/assistant-events", {}, owner) });
      expect(res.status).toBe(204);
    });

    it("tells an open page that a run started, which tool it used and that it ended, never what was said", async () => {
      await introduced();
      const res = await eventsGet()({ request: appRequest("/api/assistant-events", {}, owner) });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const readUntil = async (needle: string) => {
        while (!text.includes(needle)) {
          const { value, done } = await reader.read();
          if (done) throw new Error(`stream ended before ${needle}`);
          text += decoder.decode(value);
        }
      };
      await readUntil("retry:");

      await call(owner.userId, handleSendMessage({ text: "Secret plan" }));
      scripted.script(using([["get_overview"]], "Your private answer."));
      await tick();
      await readUntil("event: run-ended");
      await reader.cancel();

      expect(text).toContain('event: run-started\ndata: {"type":"run-started","kind":"message"}');
      expect(text).toContain('event: tool\ndata: {"type":"tool","name":"get_overview"}');
      expect(text).not.toContain("Secret plan");
      expect(text).not.toContain("Your private answer.");
    });

    it("one owner's page hears nothing of another's assistant", async () => {
      await introduced();
      await introduced(other.userId);
      const res = await eventsGet()({ request: appRequest("/api/assistant-events", {}, owner) });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = decoder.decode((await reader.read()).value);
      await call(other.userId, handleSendMessage({ text: "Hi" }));
      scripted.script(say("Hello other."));
      await tick();
      // Something of the owner's own afterwards, so the read below has an end.
      await call(owner.userId, handleSendMessage({ text: "Hi" }));
      scripted.script(say("Hello owner."));
      await tick();
      while (!text.includes("event: run-ended"))
        text += decoder.decode((await reader.read()).value);
      await reader.cancel();
      expect(text.match(/event: run-started/g)).toHaveLength(1);
    });
  });
});
