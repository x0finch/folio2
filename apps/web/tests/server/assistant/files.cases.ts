import {
  APPEND_FILE,
  FILES_SECTION_TITLE,
  OWNER_EDITS_SECTION_TITLE,
  READ_FILE,
  WRITE_FILE,
} from "@folio/bot/capabilities";
import {
  callTool,
  makeScriptedBrain,
  type Script,
  say,
  scriptedBrainLayer,
} from "@folio/bot/testing";
import { ModelSource } from "@folio/bot-effect-ai";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPUTE } from "@/lib/server/assistant/compute";
import { handleResetAssistant } from "@/lib/server/assistant/control";
import { handleGetConversation, handleSendMessage } from "@/lib/server/assistant/conversation";
import { handleDeleteFile, handleGetFile, handleGetFiles } from "@/lib/server/assistant/files";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import { folioModelSourceLayer } from "@/lib/server/assistant/model-keys";
import { handleSetChoreModel, handleSetDefaultModel } from "@/lib/server/assistant/models";
import { handleSetTimeZone } from "@/lib/server/assistant/settings";
import { HTTP_GET } from "@/lib/server/assistant/web";
import { assistantHost, attachAssistant } from "@/lib/server/platform/assistant";
import { Route as ExportRoute } from "@/routes/api/assistant-export";
import { sql } from "../_kit/database";
import { json, stubOutbound } from "../_kit/outbound";
import { call, callExit, failureOf } from "../_kit/run";
import { appRequest, type SignedIn, signUp } from "../_kit/session";

describe("assistant/files", () => {
  // The assistant's own files and its model for chores, through the production host, store and
  // tools with only the model scripted: what the tools return, what is stored, and what the
  // owner's handlers show.

  const ANTHROPIC_KEY = "sk-ant-api03-files-secret-7h2k";
  const DEFAULT = "anthropic:claude-test";
  const SMALL = "anthropic:claude-small";
  const PAGE_URL = "https://news.example/etf";
  const PAGE =
    "<html><body><h1>ETF flows</h1><p>ETF inflows were 12 thousand BTC.</p><p>Another ETF line.</p></body></html>";

  const scripted = makeScriptedBrain();
  const tick = () => Effect.runPromise(assistantHost().tick);
  const middayZone = (): string => {
    const offset = 12 - new Date().getUTCHours();
    if (offset === 0) return "Etc/GMT";
    return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  };

  let owner: SignedIn;
  beforeEach(async () => {
    await sql("DELETE FROM model_keys");
    await sql("DELETE FROM assistant_settings");
    owner = await signUp("files-owner@example.test");
    attachAssistant(makeAssistantHost(scriptedBrainLayer(scripted)));
    scripted.choreWith(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const introduced = async () => {
    stubOutbound([
      [
        "api.anthropic.com/v1/models",
        () =>
          json({
            data: [
              { id: "claude-test", display_name: "Claude Test", created_at: "2026-01-01" },
              { id: "claude-small", display_name: "Claude Small", created_at: "2026-01-02" },
            ],
            has_more: false,
          }),
      ],
      ["api.openai.com/v1/models", () => json({ data: [{ id: "gpt-5-mini", created: 1 }] })],
      [
        PAGE_URL,
        () => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
      ],
    ]);
    await call(owner.userId, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
    await call(owner.userId, handleSetDefaultModel({ ref: DEFAULT }));
    await call(owner.userId, handleSetTimeZone({ timeZone: middayZone() }));
    scripted.script(say("Hi."));
    await tick();
  };

  /** A run that calls each tool in turn, keeping what each returned, then says `text`. */
  const using =
    (calls: ReadonlyArray<readonly [string, unknown]>, out: Array<unknown>, text = ""): Script =>
    (input) =>
      Effect.gen(function* () {
        for (const [name, args] of calls) out.push(yield* callTool(input, name, args));
        return { text, usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
      });

  const SCRIPT = [
    "const page = files['pages/etf.html'];",
    "const mentions = page.split('ETF').length - 1;",
    "writeFile('reports/w49.md', '# Week 49\\nETF mentions: ' + mentions + '\\n');",
    "return { mentions };",
  ].join("\n");

  /** The weekly job: saves the page, keeps a script, runs it over the page into a report. */
  const weekly = async (out: Array<unknown>) => {
    await call(owner.userId, handleSendMessage({ text: "Write my weekly ETF report" }));
    scripted.script(
      using(
        [
          [HTTP_GET, { url: PAGE_URL, save_to: "pages/etf.html" }],
          [WRITE_FILE, { path: "scripts/report.js", content: SCRIPT }],
          [COMPUTE, { script: "scripts/report.js", files: ["pages/etf.html"] }],
          [APPEND_FILE, { path: "reports/w49.md", content: "Written by the assistant." }],
        ],
        out,
        "Your report is in reports/w49.md.",
      ),
    );
    await tick();
  };

  it("saves a fetched page, runs a kept script over it into a report, and shows the owner each file", async () => {
    await introduced();
    const out: Array<unknown> = [];
    await weekly(out);
    expect(out[0]).toEqual({
      url: PAGE_URL,
      status: 200,
      content_type: "text/html",
      saved: { path: "pages/etf.html", size: PAGE.length, cut: false },
    });
    expect(out[2]).toEqual({ result: { mentions: 3 }, written: ["reports/w49.md"] });
    const thread = await call(owner.userId, handleGetConversation({ limit: 50 }));
    expect(thread.items.flatMap((item) => (item.kind === "run" ? [item.made] : []))).toEqual([
      ["pages/etf.html", "reports/w49.md", "scripts/report.js"],
    ]);
    expect(await call(owner.userId, handleGetFiles())).toEqual([
      {
        path: "pages/etf.html",
        size: PAGE.length,
        updatedAt: expect.any(Number),
        writtenBy: "bot",
      },
      { path: "reports/w49.md", size: 51, updatedAt: expect.any(Number), writtenBy: "bot" },
      {
        path: "scripts/report.js",
        size: SCRIPT.length,
        updatedAt: expect.any(Number),
        writtenBy: "bot",
      },
    ]);
    expect((await call(owner.userId, handleGetFile({ path: "reports/w49.md" }))).content).toBe(
      "# Week 49\nETF mentions: 3\nWritten by the assistant.",
    );
    expect((await call(owner.userId, handleGetFile({ path: "pages/etf.html" }))).content).toBe(
      PAGE,
    );
  });

  it("an owner's deletion reaches the next run, which sees the file gone", async () => {
    await introduced();
    await weekly([]);
    await call(owner.userId, handleDeleteFile({ path: "reports/w49.md" }));
    expect(
      failureOf(await callExit(owner.userId, handleDeleteFile({ path: "reports/w49.md" }))),
    ).toMatchObject({ _tag: "db/InvalidInput" });

    await call(owner.userId, handleSendMessage({ text: "Anything new?" }));
    const out: Array<unknown> = [];
    scripted.script(using([[READ_FILE, { path: "reports/w49.md" }]], out, "No."));
    await tick();
    const picture = scripted.inputs.at(-1)?.picture ?? [];
    const edits = picture.find((section) => section.title === OWNER_EDITS_SECTION_TITLE)?.body;
    expect(edits).toContain("- deleted your file reports/w49.md");
    const files = picture.find((section) => section.title === FILES_SECTION_TITLE)?.body;
    expect(files).toContain("pages/etf.html");
    expect(files).not.toContain("reports/w49.md");
    expect(out[0]).toEqual({ failed: expect.stringContaining('no file "reports/w49.md"') });
  });

  it("a private run reads its files but its script keeps none", async () => {
    await introduced();
    await weekly([]);
    await call(owner.userId, handleSendMessage({ text: "Quick look", private: true }));
    const out: Array<unknown> = [];
    scripted.script(
      using(
        [
          [READ_FILE, { path: "reports/w49.md" }],
          [COMPUTE, { script: "scripts/report.js", files: ["pages/etf.html"] }],
          [HTTP_GET, { url: PAGE_URL, save_to: "pages/again.html" }],
        ],
        out,
        "Here.",
      ),
    );
    await tick();
    expect(out[0]).toMatchObject({ content: expect.stringContaining("ETF mentions: 3") });
    expect(out[1]).toEqual({ failed: expect.stringContaining("a private run keeps nothing") });
    expect(out[2]).toEqual({ failed: expect.stringContaining("a private run keeps nothing") });
    expect((await call(owner.userId, handleGetFiles())).map((file) => file.path)).toEqual([
      "pages/etf.html",
      "reports/w49.md",
      "scripts/report.js",
    ]);
  });

  it("are in the export whole, and a reset forgets them", async () => {
    await introduced();
    await weekly([]);
    const exportGet = (
      ExportRoute as unknown as {
        options: {
          server: { handlers: { GET: (ctx: { request: Request }) => Promise<Response> } };
        };
      }
    ).options.server.handlers.GET;
    const file = await (
      await exportGet({ request: appRequest("/api/assistant-export", {}, owner) })
    ).json();
    expect(file.files).toEqual([
      expect.objectContaining({ path: "pages/etf.html", content: PAGE }),
      expect.objectContaining({ path: "reports/w49.md" }),
      expect.objectContaining({ path: "scripts/report.js", content: SCRIPT }),
    ]);
    await call(owner.userId, handleResetAssistant({ confirm: true }));
    expect(await call(owner.userId, handleGetFiles())).toEqual([]);
  });

  it("condenses a fetched page on the owner's model for chores, saying which model did it", async () => {
    await introduced();
    scripted.choreWith((chore) => ({
      text: "ETF inflows: 12 thousand BTC.",
      usage: { inputTokens: 60, outputTokens: 8 },
      model: SMALL,
      ...(chore.text.includes("12 thousand") ? {} : { text: "nothing" }),
    }));
    await call(owner.userId, handleSendMessage({ text: "What were ETF flows?" }));
    const out: Array<unknown> = [];
    scripted.script(using([[HTTP_GET, { url: PAGE_URL, focus: "ETF inflows" }]], out, "12k."));
    await tick();
    expect(out[0]).toEqual({
      url: PAGE_URL,
      status: 200,
      content_type: "text/html",
      condensed: "ETF inflows: 12 thousand BTC.",
      condensed_by: SMALL,
      chars: expect.any(Number),
    });
    expect(scripted.chores.at(-1)?.instruction).toContain("Keep only what bears on: ETF inflows");
  });

  it("the model for chores is one the owner's keys list, cleared with null, and chores run on it", async () => {
    await introduced();
    const resolveChore = () =>
      Effect.runPromise(
        Effect.flatMap(ModelSource, (models) =>
          Effect.result(models.resolve(owner.userId, undefined, "chore")),
        ).pipe(Effect.provide(folioModelSourceLayer)),
      );
    expect(await resolveChore()).toMatchObject({
      _tag: "Failure",
      failure: { reason: "no-chore" },
    });
    expect(
      failureOf(await callExit(owner.userId, handleSetChoreModel({ ref: "anthropic:nope" }))),
    ).toMatchObject({ _tag: "db/InvalidInput" });
    await call(owner.userId, handleSetChoreModel({ ref: SMALL }));
    expect(await resolveChore()).toMatchObject({
      _tag: "Success",
      success: { provider: "anthropic", model: "claude-small" },
    });
    // On another provider than the default, its own key is the one opened.
    await call(
      owner.userId,
      handleSaveModelKey({ provider: "openai", key: "sk-proj-files-openai-1x9z" }),
    );
    await call(owner.userId, handleSetChoreModel({ ref: "openai:gpt-5-mini" }));
    expect(await resolveChore()).toMatchObject({
      _tag: "Success",
      success: { provider: "openai", model: "gpt-5-mini" },
    });
    await call(owner.userId, handleSetChoreModel({ ref: null }));
    expect(await resolveChore()).toMatchObject({ _tag: "Failure" });
  });
});
