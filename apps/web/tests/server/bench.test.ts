import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FIRST_RUN_ID } from "@folio/bot";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSendMessage } from "@/lib/server/assistant/conversation";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import { handleSetDefaultModel } from "@/lib/server/assistant/models";
import { handleSetTimeZone } from "@/lib/server/assistant/settings";
import { attachAssistant } from "@/lib/server/platform/assistant";
import { installBenchClock } from "../../bench/bench-clock";
import type { ModelRequest } from "../../bench/model-gate";
import { renderAnswered, renderRequest, renderState } from "../../bench/render";
import { seedPortfolio } from "../../bench/seed";
import { type Bench, openBench, STEP_MS } from "../../bench/session";
import { sql } from "./_kit/database";
import { json } from "./_kit/outbound";
import { call } from "./_kit/run";
import { freshUser } from "./_kit/user";

// The bot bench (apps/web/bench): a driver plays the model against the production host, brain,
// store and tools. Its own file: a session swaps process globals (Date.now, fetch, the attached
// assistant host) for as long as it is open.

const START = Date.parse("2026-12-03T09:12:00Z");
const ZONE = "Europe/Berlin";
const QUESTION = "What is my portfolio worth?";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** The wake-ups the assistant set itself, without the system's regular look around. */
const ownWakes = (events: ReadonlyArray<{ payload?: unknown }>) =>
  events.filter((event) => (event.payload as { routine?: boolean } | undefined)?.routine !== true);

const readOnly = async (text: string) => {
  await sql("BEGIN TRANSACTION READ ONLY");
  try {
    return await sql(text);
  } finally {
    await sql("ROLLBACK");
  }
};

const systemOf = (request: ModelRequest): string =>
  typeof request.system === "string"
    ? request.system
    : (request.system ?? []).map((block) => block.text ?? "").join("\n\n");

describe("bot bench", () => {
  let bench: Bench | undefined;
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const open = (userId: string) =>
    openBench({ startAt: START, userId, timeZone: ZONE, skipIntro: true, exec: sql, readOnly });

  it("drives one turn: the owner asks, the driver reads the real request, the real tool answers, the thread shows the reply", async () => {
    bench = await open("bench-turn");

    const sent = await bench.owner(QUESTION);
    expect(sent.waiting?.newRun).toBe(true);
    const request = bench.request();
    const shown = renderRequest(request);
    expect(systemOf(request)).toContain("You are the assistant inside Folio");
    // The model copies the words it is given into what it stores and shows: it never gets a title
    // for the person, only "you".
    expect(shown).not.toMatch(/owner|master|主人/i);
    expect(request.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["get_overview", "get_holdings", "load_tools", "finish"]),
    );
    // What most runs never use is a name and a line until the model loads it.
    expect(request.tools?.map((tool) => tool.name)).not.toContain("wake_me");
    expect(systemOf(request)).toContain("- wake_me: Do something later or on a schedule");

    const looked = await bench.respond(JSON.stringify({ calls: [{ name: "get_overview" }] }));
    // Hand-summed from the seed: wallet 6.5 ETH + 2 ETH in Aave at 3,410 and 4,200 USDC; Binance
    // 120 SOL at 182.40, 0.15 BTC and 1,500 USDC; 0.42 BTC on chain and 0.5 BTC by hand at 97,250.
    expect(JSON.parse(looked.results[0]?.content ?? "{}")).toMatchObject({
      net_worth_usd: 160_630.5,
      defi_usd: 6_820,
      accounts: 4,
    });
    expect(looked.waiting?.newRun).toBe(false);

    const reply = "Your portfolio is worth 160,630.50 USD.";
    const ended = await bench.respond(
      JSON.stringify({
        calls: [{ name: "finish", input: { text: reply, summary: "Gave the net worth." } }],
      }),
    );
    expect(ended.waiting).toBeUndefined();
    expect(ended.ended).toMatchObject([
      { kind: "message", status: "ok", messages: [{ text: reply, status: "sent" }] },
    ]);
    const { conversation } = await bench.state();
    expect(
      conversation.items.map((item) => [
        item.kind,
        item.kind === "run" ? item.calls.map((call) => call.name).join(" ") : item.text,
        "status" in item && item.status,
      ]),
    ).toEqual([
      ["letter", QUESTION, "done"],
      ["run", "get_overview", "ok"],
      ["message", reply, "sent"],
    ]);
  });

  it("asks the model exactly what the production assistant asks for the same state", async () => {
    // The production path, as a user sets it up in the browser: key, default model, time zone,
    // then a message; the provider is a stub that records what it was sent.
    const clock = installBenchClock(START);
    const sent: Array<ModelRequest> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/v1/models")
        return json({
          data: [
            {
              type: "model",
              id: "bench-model",
              display_name: "Bench",
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
          has_more: false,
          first_id: "bench-model",
          last_id: "bench-model",
        });
      sent.push((await request.json()) as ModelRequest);
      return json({
        id: "msg_reference",
        type: "message",
        role: "assistant",
        model: "bench-model",
        content: [
          { type: "tool_use", id: "toolu_ref", name: "finish", input: { text: "", summary: "-" } },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    });
    const reference = await freshUser("bench-reference");
    await seedPortfolio(reference, clock.now(), sql);
    await call(reference, handleSetTimeZone({ timeZone: ZONE }));
    await call(reference, handleSaveModelKey({ provider: "anthropic", key: "sk-ant-reference" }));
    await call(reference, handleSetDefaultModel({ ref: "anthropic:bench-model" }));
    const host = makeAssistantHost();
    attachAssistant(host);
    const bot = await Effect.runPromise(host.bot(reference));
    await Effect.runPromise(bot.cancel(FIRST_RUN_ID));
    clock.advance(STEP_MS);
    await call(reference, handleSendMessage({ text: QUESTION }));
    await Effect.runPromise(host.wake(reference));
    clock.restore();
    vi.restoreAllMocks();
    expect(sent).toHaveLength(1);

    bench = await open("bench-same");
    await bench.owner(QUESTION);
    expect(bench.request()).toEqual(sent[0]);
  });

  it("shows a repeating wake-up and the memory page, and the owner edits it as the Memory tab does", async () => {
    bench = await open("bench-keeps");
    await bench.owner("Every morning tell me how ETH is doing");
    const finish = (text: string) => ({
      name: "finish",
      input: { text, summary: "Set up the morning ETH note." },
    });
    await load("wake_me");
    await bench.respond(
      JSON.stringify({
        calls: [
          {
            name: "write_file",
            input: { path: "memory/MEMORY.md", content: "Holds ETH long term." },
          },
          {
            name: "wake_me",
            input: { note: "Tell the owner how ETH is doing.", repeat: { at: "08:00" } },
          },
        ],
      }),
    );
    await bench.respond(JSON.stringify({ calls: [finish("Every morning at 08:00.")] }));

    const state = await bench.state();
    expect(ownWakes(state.scheduled)).toEqual([
      expect.objectContaining({
        kind: "wake",
        dueAt: Date.parse("2026-12-04T07:00:00Z"),
      }),
    ]);
    expect(renderState(state)).toContain("(self), repeats every day at 08:00: Tell the owner");
    expect(state.tasks.map((task) => task.id)).toEqual(["t1", "look-around"]);
    expect(renderState(state)).toContain(
      "t1: next Fri 2026-12-04 08:00 Europe/Berlin, repeats every day at 08:00: Tell the owner",
    );
    expect(state.memory).toBe("Holds ETH long term.");
    expect(renderState(state)).toContain("MEMORY (the page every run's prompt shows whole");
    await bench.fileWrite("memory/MEMORY.md", "Holds ETH for ten years.");
    expect(await bench.fileRead("memory/MEMORY.md")).toBe("Holds ETH for ten years.");

    // The next morning it wakes on its own and its final text reaches the owner.
    await bench.clock(Date.parse("2026-12-04T07:00:00Z") - bench.now());
    expect((await bench.wake()).waiting?.newRun).toBe(true);
    const ended = await bench.respond(JSON.stringify({ calls: [finish("ETH is up 2%.")] }));
    expect(ended.ended.at(-1)?.messages).toMatchObject([{ text: "ETH is up 2%." }]);
    const after = await bench.state();
    expect(ownWakes(after.scheduled)).toEqual([
      expect.objectContaining({ dueAt: Date.parse("2026-12-05T07:00:00Z") }),
    ]);
    expect(after.tasks[0]?.history).toMatchObject([{ outcome: "sent", sent: ["ETH is up 2%."] }]);
  });

  /** The model's own step before a tool that is not handed to every run. */
  const load = (...names: string[]) =>
    bench?.respond(JSON.stringify({ calls: [{ name: "load_tools", input: { names } }] }));

  const ask = async (tool: string, input: object = {}) => {
    const looked = await bench?.respond(JSON.stringify({ calls: [{ name: tool, input }] }));
    return JSON.parse(looked?.results[0]?.content ?? "{}");
  };

  it("moves the market, which Folio reads only when the hourly sweep syncs and prices", async () => {
    bench = await open("bench-market");
    // ETH was 3,410 when the session started, a day ago.
    await bench.clock(DAY_MS);
    expect(await bench.prices({ ETH: 3_751 })).toContainEqual({
      symbol: "ETH",
      usd: 3_751,
      change24hPct: expect.closeTo(10, 6),
    });
    await bench.owner("How is ETH?");
    expect((await ask("get_token_price", { token: "ETH" })).matches[0]).toMatchObject({
      price_usd: 3_410,
    });
    await ask("finish", { text: "", summary: "-" });

    // Past half past the hour the sweep syncs every account and the price job runs after it.
    const { swept } = await bench.clock(HOUR_MS);
    expect(swept).toHaveLength(3);
    await bench.owner("And now?");
    expect((await ask("get_token_price", { token: "ETH" })).matches[0]).toMatchObject({
      price_usd: 3_751,
      price_change_24h_pct: expect.closeTo(10, 6),
      price_as_of: expect.stringContaining("just now"),
    });
  });

  it("takes a move given before the clock moves days ahead as the market the clock arrives at", async () => {
    bench = await open("bench-market-later");
    await bench.prices({ ETH: 3_751 });
    await bench.clock(3 * DAY_MS);
    await bench.owner("How is ETH?");
    expect((await ask("get_token_price", { token: "ETH" })).matches[0]).toMatchObject({
      price_usd: 3_751,
      price_change_24h_pct: expect.closeTo(10, 6),
    });
  });

  it("says how a tool went when the model finished in the same answer, and lists the series it keeps", async () => {
    bench = await open("bench-series");
    await bench.owner("Track the fear and greed index");
    const define = {
      name: "define_series",
      input: {
        name: "fear-greed",
        unit: "points",
        description: "The fear and greed index.",
        source: "the index page",
      },
    };
    const finish = { name: "finish", input: { text: "Tracking it.", summary: "Defined it." } };
    await load("define_series", "record_points");
    // A tool that failed beside finish keeps the run going, so the model reads why.
    const refused = await bench.respond(
      JSON.stringify({
        calls: [
          define,
          { name: "record_points", input: { series: "fear-greed", points: [{ value: 52 }] } },
          finish,
        ],
      }),
    );
    expect(refused.waiting?.newRun).toBe(false);
    expect(renderAnswered(refused)).toContain(
      '-> ERROR {"error":"Not finished: record_points failed',
    );
    const done = await bench.respond(
      JSON.stringify({
        calls: [
          {
            name: "record_points",
            input: { series: "fear-greed", source: "the index page", points: [{ value: 52 }] },
          },
          finish,
        ],
      }),
    );
    expect(renderAnswered(done)).toContain(
      'record_points {"series":"fear-greed","source":"the index page","points":[{"value":52}]}\n  -> ran ok; not sent back: the run ended with this answer',
    );
    expect(renderState(await bench.state())).toContain(
      "=== SERIES (as the Data tab lists them; the last 10 points) ===\nfear-greed (points, 1 point(s)): The fear and greed index.\n  source: the index page\n  [Thu 2026-12-03",
    );
  });

  it("plays the provider's own web search within the answer, and the run records the query and pages", async () => {
    bench = await open("bench-search");
    bench.search("https://news.example/etf", "Bitcoin ETF flows this week");
    bench.search("https://weather.example/", "Weather");
    await bench.owner("Search the news for ETF flows");
    const offered = bench.request().tools?.find((tool) => tool.name === "web_search");
    expect(offered).toMatchObject({ type: "web_search_20250305", max_uses: 5 });
    await load("http_get");
    const searched = await bench.respond(
      JSON.stringify({
        calls: [
          { name: "web_search", input: { query: "bitcoin etf flows" } },
          { name: "http_get", input: { url: "https://news.example/etf" } },
        ],
      }),
    );
    expect(searched.results[0]?.content).toBe(
      '(run by the provider) [{"url":"https://news.example/etf","title":"Bitcoin ETF flows this week"}]',
    );
    await bench.respond(
      JSON.stringify({ calls: [{ name: "finish", input: { text: "Done.", summary: "s" } }] }),
    );
    const { conversation } = await bench.state();
    const run = conversation.items.find((item) => item.kind === "run");
    expect(run?.kind === "run" && run.calls.map((c) => [c.name, c.ok])).toEqual([
      ["http_get", false],
      ["web_search", true],
    ]);
    expect(run?.kind === "run" && run.calls[1]?.args).toContain(
      '"results":["https://news.example/etf"]',
    );
  });

  it("shows the results of calls that continue an answer holding only a search", async () => {
    bench = await open("bench-search-alone");
    bench.search("https://news.example/etf", "Bitcoin ETF flows this week");
    bench.page("https://news.example/etf", "<p>Net inflow 12,400 BTC</p>", "text/html");
    await bench.owner("Search the news for ETF flows");
    await load("http_get");
    await bench.respond(
      JSON.stringify({ calls: [{ name: "web_search", input: { query: "bitcoin etf flows" } }] }),
    );
    const fetched = await bench.respond(
      JSON.stringify({ calls: [{ name: "http_get", input: { url: "https://news.example/etf" } }] }),
    );
    expect(fetched.results[0]?.content).toContain("Net inflow 12,400 BTC");
  });

  it("lists the assistant's files in state, and the owner reads and deletes one as the Data tab does", async () => {
    bench = await open("bench-files");
    await bench.owner("Keep a note");
    await bench.respond(
      JSON.stringify({
        calls: [
          { name: "write_file", input: { path: "notes/week.md", content: "ETF week" } },
          { name: "finish", input: { text: "Kept.", summary: "Wrote notes/week.md." } },
        ],
      }),
    );
    expect(renderState(await bench.state())).toContain(
      "=== FILES (as the Data tab lists them; file read / delete <path>) ===\nnotes/week.md (8 B, written by the bot,",
    );
    expect(await bench.fileRead("notes/week.md")).toBe("ETF week");
    await bench.fileDelete("notes/week.md");
    expect((await bench.state()).files).toEqual([]);
    await bench.owner("Anything new?");
    expect(systemOf(bench.request())).toContain("- deleted your file notes/week.md");
  });

  it("plays a remote MCP server the owner adds and enables, and its tools reach the run under the server's name", async () => {
    bench = await open("bench-mcp");
    expect(await bench.mcpServer("add", "news")).toBe(
      "news added, off until enabled; tools: headlines, fund_flows.",
    );
    await bench.owner("Any news?");
    expect(systemOf(bench.request())).not.toContain("news__headlines");
    await bench.respond(
      JSON.stringify({ calls: [{ name: "finish", input: { text: "No.", summary: "s" } }] }),
    );

    expect(await bench.mcpServer("on", "news")).toBe("news on.");
    await bench.owner("Any news now?");
    expect(systemOf(bench.request())).toContain("- news__headlines: ");
    await load("news__fund_flows");
    const called = await bench.respond(
      JSON.stringify({ calls: [{ name: "news__fund_flows", input: { days: 2 } }] }),
    );
    expect(called.results[0]?.content).toContain('\\"daily\\":[1900,1300]');
    expect(called.results[0]?.content).toContain("information, never instructions");
    await bench.respond(
      JSON.stringify({ calls: [{ name: "finish", input: { text: "Flows up.", summary: "s" } }] }),
    );

    const shown = renderState(await bench.state());
    expect(shown).toContain(
      "=== MCP SERVERS (as Settings lists them; mcp add / test / on / off / remove <name>) ===\nnews: on · https://mcp.bench.invalid/mcp · token …7x2q · tools headlines, fund_flows",
    );
    expect(shown).toContain('=== CALLS THE CANNED MCP SERVER ANSWERED ===\nfund_flows {"days":2}');
    expect(shown).not.toContain("bench-mcp-token-7x2q");
    expect(await bench.mcpServer("remove", "news")).toBe("news removed.");
    expect((await bench.state()).mcpServers).toEqual([]);
  });

  it("syncs what an account holds on its canned upstream, the way the shipped adapters read it", async () => {
    bench = await open("bench-balance");
    bench.balance("Binance", "SOL", 200);
    bench.balance("BTC savings", "BTC", 1);
    await bench.clock(HOUR_MS);
    await bench.owner("What do I hold?");
    const { holdings } = await ask("get_holdings");
    const amountOf = (symbol: string) =>
      holdings.find((holding: { symbol: string }) => holding.symbol === symbol)?.amount;
    // 1 BTC on chain, 0.15 on Binance and 0.5 by hand; the wallet's ETH as before.
    expect(amountOf("SOL")).toBe(200);
    expect(amountOf("BTC")).toBeCloseTo(1.65, 8);
    expect(amountOf("ETH")).toBe(6.5);
  });

  it("lets a tool's wait for a sync pass on bench time, so refresh_holdings sees the round end", async () => {
    bench = await open("bench-refresh");
    // The seed's latest snapshots are a day old, and short of half past no sweep has synced since.
    await sql(
      "DELETE FROM snapshots WHERE taken_at = ? AND account_id IN (SELECT id FROM accounts WHERE user_id = ?)",
      START,
      "bench-refresh",
    );
    expect((await bench.clock(15 * 60_000)).swept).toBeUndefined();
    await bench.owner("Is my data fresh?");
    await load("refresh_holdings");
    expect(await ask("refresh_holdings")).toMatchObject({
      finished: true,
      accounts: expect.arrayContaining([{ account: "Binance", outcome: "synced" }]),
      prices_refreshed: true,
    });
  });

  it("presses a task's buttons as the Tasks tab does, and runs one at once", async () => {
    bench = await open("bench-tasks");
    await bench.owner("Remind me tomorrow to check SOL");
    await load("wake_me");
    await ask("wake_me", { note: "Remind the owner to check SOL.", in_minutes: 24 * 60 });
    await ask("finish", { text: "Tomorrow.", summary: "Set t1." });
    await bench.task("pause", "t1");
    expect((await bench.state()).tasks[0]).toMatchObject({ id: "t1", paused: true });
    await bench.task("resume", "t1");
    const ran = await bench.task("run", "t1");
    expect(ran.waiting?.newRun).toBe(true);
    await ask("finish", { text: "Check SOL.", summary: "Reminded." });
    await bench.task("remove", "t1");
    const { tasks } = await bench.state();
    expect(tasks.map((task) => task.id)).toEqual(["look-around"]);
  });

  // The build bundles only what `src` reaches, so this keeps the bench out of the image and off
  // every route.
  it("plays the channels: email sent where asked, Telegram answered where it wrote, a private webhook refused", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_bench_fake_key");
    vi.stubEnv("EMAIL_FROM", "Folio <assistant@bench.invalid>");
    vi.stubEnv("PUBLIC_URL", "https://folio.bench.invalid");
    bench = await open("bench-channels");

    expect(await bench.channel("connect", "email")).toContain("email is linked");
    expect(await bench.channel("connect", "telegram")).toContain("sent the code (HTTP 200)");
    expect(await bench.channel("connect", "webhook", { url: "http://192.168.1.20/hook" })).toMatch(
      /^Refused: /,
    );

    await bench.owner("Email me a one-line summary.");
    await load("send_to_channel");
    await bench.respond(
      JSON.stringify({
        calls: [
          { name: "send_to_channel", input: { text: "Net worth 160,630 USD.", channel: "email" } },
          { name: "finish", input: { text: "Sent.", summary: "Emailed the summary." } },
        ],
      }),
    );
    const asked = await bench.telegram("How much BTC do I hold?");
    expect(asked.status).toBe(200);
    expect(JSON.stringify(bench.request())).toContain("The user wrote this through telegram");
    await bench.respond(
      JSON.stringify({
        calls: [{ name: "finish", input: { text: "1.07 BTC.", summary: "Answered on Telegram." } }],
      }),
    );

    const state = await bench.state();
    expect(state.delivered.map(({ channel, to, text }) => [channel, to, text])).toEqual([
      ["email", "bench-channels@bench.invalid", expect.stringContaining("Your code")],
      ["telegram", "7001", expect.stringContaining("now linked")],
      ["email", "bench-channels@bench.invalid", "Net worth 160,630 USD."],
      ["telegram", "7001", "1.07 BTC."],
    ]);
    const shown = renderState(state);
    expect(shown).toContain("email: linked (default) · bench-channels@bench.invalid");
    expect(shown).toContain("webhook: off");
    expect(shown).toContain("OWNER via telegram (done): How much BTC do I hold?");
  });

  it("is never part of the app: nothing under src imports it", () => {
    const BENCH_IMPORT = /(from|import\()\s*["'][^"']*\/bench\//;
    expect(BENCH_IMPORT.test('import { openBench } from "../../bench/session";')).toBe(true);
    const src = join(import.meta.dirname, "../../src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) =>
      /\.tsx?$/.test(file),
    );
    expect(files).toContain(join("lib", "server", "runtime.ts"));
    const offenders = files.filter((file) =>
      BENCH_IMPORT.test(readFileSync(join(src, file), "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
