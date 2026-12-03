import { type BotMessage, FIRST_RUN_ID, type RunRecord } from "@folio/bot";
import { SKILLS_NAMESPACE } from "@folio/bot/capabilities";
import { Clock, Effect } from "effect";
import {
  ChannelKindInput,
  ConnectWebhookInput,
  handleConfirmEmail,
  handleConnectEmail,
  handleConnectTelegram,
  handleConnectWebhook,
  handleDisconnectChannel,
  handleGetChannels,
  handleSetDefaultChannel,
  handleTestChannel,
  TELEGRAM_SECRET_HEADER,
} from "@/lib/server/assistant/channels";
import {
  AnswerApprovalInput,
  handleAnswerApproval,
  handleGetConversation,
  handleGetTimeline,
  handleSendMessage,
  SendMessageInput,
} from "@/lib/server/assistant/conversation";
import {
  FilePathInput,
  handleDeleteFile,
  handleGetFile,
  handleGetFiles,
} from "@/lib/server/assistant/files";
import { type AssistantHost, makeAssistantHost } from "@/lib/server/assistant/host";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import {
  AddMcpServerInput,
  handleAddMcpServer,
  handleCheckMcpServer,
  handleGetMcpServers,
  handleRemoveMcpServer,
  handleSetMcpServerEnabled,
  McpServerNameInput,
} from "@/lib/server/assistant/mcp";
import {
  DeleteMemoryInput,
  handleDeleteMemory,
  handleGetMemory,
  handleUpdateMemory,
  UpdateMemoryInput,
} from "@/lib/server/assistant/memory";
import { handleSetDefaultModel } from "@/lib/server/assistant/models";
import { DismissPinInput, handleDismissPin, handleGetPins } from "@/lib/server/assistant/pins";
import { DEFAULT_TIME_ZONE } from "@/lib/server/assistant/readiness";
import { handleGetSeries } from "@/lib/server/assistant/series";
import { handleGetAssistantStatus, handleSetTimeZone } from "@/lib/server/assistant/settings";
import {
  handleDeleteSkill,
  handleGetSkills,
  handleRestoreSkill,
  handleSaveSkill,
  handleSetSkillEnabled,
  SaveSkillInput,
} from "@/lib/server/assistant/skills";
import { postgresBotStore } from "@/lib/server/assistant/store";
import {
  handleGetTasks,
  handlePauseTask,
  handleRemoveTask,
  handleResumeTask,
  handleRunTask,
  TaskInput,
} from "@/lib/server/assistant/tasks";
import { resolveJob } from "@/lib/server/jobs/registry";
import { runOneDueJob } from "@/lib/server/jobs/runner";
import { databaseJobStore } from "@/lib/server/jobs/store";
import { attachAssistant } from "@/lib/server/platform/assistant";
import { connectWorker } from "@/lib/server/platform/job-queue";
import { runBackground, runForUser } from "@/lib/server/runtime";
import { fanOutAllUsers } from "@/lib/server/sync/round-start";
import { Route as TelegramRoute } from "@/routes/api/assistant-telegram/$hook";
import { type BenchClock, installBenchClock } from "./bench-clock";
import {
  BENCH_OWNER_CHAT,
  BENCH_TELEGRAM_TOKEN,
  BENCH_WEBHOOK_HOST,
  makeCannedChannels,
} from "./canned-channels";
import { BENCH_MCP_TOKEN, BENCH_MCP_URL, makeCannedMcp } from "./canned-mcp";
import { type CannedMarket, cannedUpstream } from "./canned-upstreams";
import {
  BENCH_MODEL_ORIGIN,
  BENCH_MODEL_REF,
  type CannedPage,
  type CannedSearchResult,
  type DriverReply,
  type ModelGate,
  type ModelRequest,
  makeModelGate,
  type ToolCall,
} from "./model-gate";
import { SEED_COINS, seedBook, seedPortfolio } from "./seed";

// One bench session: a seeded owner, the production assistant host on the production brain, and
// the model provider replaced by whoever drives the bench. Each command returns what it did as
// data; `render.ts` turns that into what the driver reads.

const BENCH_USER = "bench-owner";
/** What a model call, an owner's action or an answer costs in bench time. */
export const STEP_MS = 1_000;
/** The tool every run of the provider brain ends with; its call is not a tool the run records. */
const FINISH_CALL = "finish";
const RECENT_RUNS = 50;
const JOURNAL_ENTRIES = 20;
/** Results one canned search returns, as many as a provider search often shows. */
const SEARCH_RESULTS = 5;
const BENCH_KEY = "sk-ant-bench-driver-0000";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PERCENT = 100;
/** Production's hourly sweep fires at half past (schedules/list.ts). */
const SWEEP_MINUTE_MS = 30 * 60_000;
/**
 * A sleep on bench time this short (a tool polling a sync, a rate gate) ends by itself once
 * nothing else is moving; a longer one waits for `clock`. Far below a run's own time limit, which a
 * jump must never reach.
 */
const AUTO_ADVANCE_MAX_MS = 10_000;
/** Real time with nothing happening before the bench calls the process idle. */
const IDLE_REAL_MS = 30;

const lastSweepTick = (at: number): number =>
  Math.floor((at - SWEEP_MINUTE_MS) / HOUR_MS) * HOUR_MS + SWEEP_MINUTE_MS;

const realPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Rows = ReadonlyArray<Record<string, unknown>>;

export interface BenchOptions {
  readonly startAt: number;
  readonly userId?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly allowHosts?: ReadonlyArray<string> | undefined;
  readonly skipIntro?: boolean | undefined;
  /** Raw SQL on the bench database, `?` placeholders, for the seed. */
  readonly exec: (text: string, ...params: unknown[]) => Promise<Rows>;
  /** A query that cannot write. */
  readonly readOnly: (text: string) => Promise<Rows>;
  /** Called with every transcript entry as it happens, so a session survives its process. */
  readonly onLog?: ((entry: LogEntry) => void) | undefined;
}

export interface RunReport {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly summary: string;
  readonly error?: string | undefined;
  readonly toolCalls: RunRecord["toolCalls"];
  readonly messages: ReadonlyArray<Pick<BotMessage, "to" | "text" | "status" | "system">>;
}

export interface ToolResult {
  readonly name: string;
  readonly input: unknown;
  /** What the model receives; absent when the run ended before the results went back. */
  readonly content?: string | undefined;
  readonly isError?: boolean | undefined;
  /** How a call the model never saw the result of went, from the ended run's record. */
  readonly ran?: "ok" | "failed" | undefined;
}

/** Where the session stands after a command: a model call waiting on the driver, or nothing running. */
export interface Outcome {
  readonly at: number;
  readonly waiting?: { readonly request: ModelRequest; readonly newRun: boolean } | undefined;
  readonly ended: ReadonlyArray<RunReport>;
}

export interface Answered extends Outcome {
  readonly results: ReadonlyArray<ToolResult>;
  /** What else the brain told the model after the tool results, e.g. a demand to finish. */
  readonly appended: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}

export type LogEntry =
  | {
      readonly type: "start";
      readonly at: number;
      readonly timeZone: string;
      readonly accounts: ReadonlyArray<string>;
    }
  | { readonly type: "owner"; readonly at: number; readonly text: string; readonly flags: object }
  | { readonly type: "answer"; readonly at: number; readonly id: string; readonly decision: string }
  | { readonly type: "clock"; readonly at: number; readonly to: number }
  | { readonly type: "wake"; readonly at: number }
  | {
      readonly type: "prices";
      readonly at: number;
      readonly quotes: ReadonlyArray<{
        readonly symbol: string;
        readonly usd: number;
        readonly change24hPct: number;
      }>;
    }
  | {
      readonly type: "memory";
      readonly at: number;
      readonly action: "edit" | "delete";
      readonly id: string;
      readonly text?: string;
    }
  | {
      readonly type: "skill";
      readonly at: number;
      readonly action: "edit" | "delete" | "enable" | "disable" | "restore";
      readonly id: string;
      readonly detail?: string;
    }
  | {
      readonly type: "page";
      readonly at: number;
      readonly url: string;
      readonly contentType: string;
      readonly chars: number;
    }
  | {
      readonly type: "search";
      readonly at: number;
      readonly url: string;
      readonly title: string;
    }
  | {
      readonly type: "balance";
      readonly at: number;
      readonly account: string;
      readonly symbol: string;
      readonly amount: number;
    }
  | {
      readonly type: "task";
      readonly at: number;
      readonly action: TaskAction;
      readonly id: string;
    }
  | { readonly type: "pin"; readonly at: number; readonly action: "dismiss"; readonly key: string }
  | {
      readonly type: "file";
      readonly at: number;
      readonly action: "read" | "delete";
      readonly path: string;
    }
  /** The owner on the MCP servers screen in Settings: what they did and what came of it. */
  | {
      readonly type: "mcp";
      readonly at: number;
      readonly action: McpAction;
      readonly name: string;
      readonly outcome: string;
    }
  /** Production's hourly sweep, run once for the ticks the clock passed, and the jobs it queued. */
  | { readonly type: "sweep"; readonly at: number; readonly accounts: ReadonlyArray<string> }
  | { readonly type: "request"; readonly at: number; readonly request: ModelRequest }
  | { readonly type: "response"; readonly at: number; readonly reply: DriverReply }
  | { readonly type: "run"; readonly at: number; readonly run: RunReport }
  /** The owner on the Channels screen: what they did and what came of it. */
  | {
      readonly type: "channel";
      readonly at: number;
      readonly action: ChannelAction;
      readonly kind: string;
      readonly outcome: string;
    }
  /** The owner writes from a Telegram chat; Telegram posts it to the app's webhook route. */
  | {
      readonly type: "telegram";
      readonly at: number;
      readonly chat: number;
      readonly text: string;
      readonly status: number;
    };

const CHANNEL_ACTIONS = ["connect", "default", "test", "disconnect"] as const;
export type ChannelAction = (typeof CHANNEL_ACTIONS)[number];
export const isChannelAction = (value: string | undefined): value is ChannelAction =>
  CHANNEL_ACTIONS.some((action) => action === value);
const BENCH_WEBHOOK_URL = `https://${BENCH_WEBHOOK_HOST}/folio`;
// The switch on Settings: on lets runs use the server's tools.
const MCP_ACTIONS = ["add", "test", "on", "off", "remove"] as const;
export type McpAction = (typeof MCP_ACTIONS)[number];
export const isMcpAction = (value: string | undefined): value is McpAction =>
  MCP_ACTIONS.some((action) => action === value);

export class BenchInputError extends Error {}

const TASK_ACTIONS = {
  run: handleRunTask,
  pause: handlePauseTask,
  resume: handleResumeTask,
  remove: handleRemoveTask,
};
export type TaskAction = keyof typeof TASK_ACTIONS;
export const isTaskAction = (value: string | undefined): value is TaskAction =>
  value !== undefined && value in TASK_ACTIONS;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REPLY_KEYS = new Set(["text", "calls"]);
const CALL_KEYS = new Set(["name", "input"]);

/** The driver's answer, checked: `{"text"?: string, "calls"?: [{"name": string, "input"?: object}]}`. */
const parseReply = (raw: string): DriverReply => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new BenchInputError("the answer is not JSON");
  }
  if (!isRecord(value)) throw new BenchInputError("the answer must be a JSON object");
  const extra = Object.keys(value).filter((key) => !REPLY_KEYS.has(key));
  if (extra.length > 0)
    throw new BenchInputError(`unknown field(s) ${extra.join(", ")}; use text and calls`);
  const { text, calls } = value;
  if (text !== undefined && typeof text !== "string")
    throw new BenchInputError("text must be a string");
  if (calls !== undefined && !Array.isArray(calls))
    throw new BenchInputError("calls must be an array");
  const parsed: Array<ToolCall> = (calls ?? []).map((call: unknown, index: number) => {
    if (!isRecord(call) || typeof call.name !== "string")
      throw new BenchInputError(`calls[${index}] needs a name`);
    const unknown = Object.keys(call).filter((key) => !CALL_KEYS.has(key));
    if (unknown.length > 0)
      throw new BenchInputError(`calls[${index}] has unknown field(s) ${unknown.join(", ")}`);
    if (call.input !== undefined && !isRecord(call.input))
      throw new BenchInputError(`calls[${index}].input must be an object`);
    return { name: call.name, input: (call.input as Record<string, unknown>) ?? {} };
  });
  if ((text ?? "") === "" && parsed.length === 0)
    throw new BenchInputError("an answer needs text, calls, or both");
  return { text, calls: parsed };
};

interface ToolResultBlock {
  readonly type: "tool_result";
  readonly tool_use_id: string;
  readonly content?: unknown;
  readonly is_error?: boolean;
}

const isToolResult = (block: unknown): block is ToolResultBlock =>
  isRecord(block) && block.type === "tool_result" && typeof block.tool_use_id === "string";

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        return isRecord(part) && typeof part.text === "string" ? part.text : JSON.stringify(part);
      })
      .join("\n");
  return JSON.stringify(content);
};

export const openBench = async (options: BenchOptions) => {
  const userId = options.userId ?? BENCH_USER;
  const clock: BenchClock = installBenchClock(options.startAt);
  const previousFetch = globalThis.fetch;
  const previousBaseUrl = process.env.ANTHROPIC_BASE_URL;
  // The market as the canned exchange and price source quote it; `prices` moves it.
  const quotes = new Map(
    Object.entries(SEED_COINS).map(([symbol, coin]) => [
      symbol,
      [
        { at: options.startAt - DAY_MS, usd: coin.dayBefore },
        { at: options.startAt, usd: coin.usd },
      ],
    ]),
  );
  /** Quotes `prices` gave since the clock last moved. */
  const moved = new Set<{ at: number; usd: number }>();
  // Pages the web answers with, by exact URL; `page` sets one.
  const pages = new Map<string, CannedPage>();
  // What the provider's own web search finds; `search` adds a result.
  const searchIndex: Array<CannedSearchResult> = [];
  const searchFor = (query: string): ReadonlyArray<CannedSearchResult> => {
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length > 2);
    const matching = searchIndex.filter((result) =>
      words.some((word) => `${result.title} ${result.url}`.toLowerCase().includes(word)),
    );
    return (matching.length > 0 ? matching : searchIndex).slice(0, SEARCH_RESULTS);
  };
  const quoteNow = (symbol: string, series: ReadonlyArray<{ at: number; usd: number }>) => {
    const now = clock.now();
    const usd = series.filter((quote) => quote.at <= now).at(-1)?.usd ?? 0;
    const before = series.filter((quote) => quote.at <= now - DAY_MS).at(-1) ?? series.at(0);
    const change24hPct =
      before !== undefined && before.usd > 0 ? (usd / before.usd - 1) * PERCENT : 0;
    return [symbol, { usd, change24hPct }] as const;
  };
  const market: CannedMarket = {
    bySymbol: () => new Map([...quotes].map(([symbol, series]) => quoteNow(symbol, series))),
    coinOf: (symbol) => SEED_COINS[symbol]?.coin,
  };
  // What each synced account holds, as its canned upstream answers; `balance` changes it.
  const book = seedBook();
  // The owner's Telegram bot, the email provider and the owner's webhook; `state` lists what they got.
  const channels = makeCannedChannels(clock.now);
  // A news server the owner may connect over MCP; `state` lists the calls it answered.
  const mcp = makeCannedMcp({ token: BENCH_MCP_TOKEN });
  const gate: ModelGate = makeModelGate({
    passthrough: previousFetch,
    allowHosts: options.allowHosts ?? [],
    pages,
    search: searchFor,
    upstream: async (url, request) =>
      cannedUpstream(url, book, market, clock.now()) ??
      (await channels.answer(url, request)) ??
      (await mcp.answer(url, request)),
  });
  globalThis.fetch = gate.fetch;
  process.env.ANTHROPIC_BASE_URL = BENCH_MODEL_ORIGIN;

  const log: Array<LogEntry> = [];
  const record = (entry: LogEntry) => {
    log.push(entry);
    options.onLog?.(entry);
  };
  const store = postgresBotStore();

  await options.exec(
    'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, false, now(), now())',
    userId,
    "Bench Owner",
    `${userId}@bench.invalid`,
  );
  const accounts = await seedPortfolio(userId, clock.now(), options.exec);
  if (options.timeZone !== undefined)
    await runForUser(userId, handleSetTimeZone({ timeZone: options.timeZone }));
  record({
    type: "start",
    at: clock.now(),
    timeZone: options.timeZone ?? DEFAULT_TIME_ZONE,
    accounts: Object.keys(accounts),
  });
  await runForUser(userId, handleSaveModelKey({ provider: "anthropic", key: BENCH_KEY }));
  await runForUser(userId, handleSetDefaultModel({ ref: BENCH_MODEL_REF }));

  // The production job runner, stepped by the bench instead of polling: a queued job runs at once,
  // so a sync round and the price job after it finish before the command that started them returns.
  // Jobs keep Effect's own clock, so a rate gate's short wait passes in real time.
  const jobHandlers = { resolve: resolveJob, execute: runBackground };
  let jobs: Promise<void> | undefined;
  let jobsAgain = false;
  const drainJobs = (): Promise<void> => {
    if (jobs !== undefined) {
      jobsAgain = true;
      return jobs;
    }
    jobs = (async () => {
      do {
        jobsAgain = false;
        let step = await runOneDueJob(databaseJobStore(), jobHandlers);
        while (step.ran !== null) step = await runOneDueJob(databaseJobStore(), jobHandlers);
      } while (jobsAgain);
    })().finally(() => {
      jobs = undefined;
    });
    return jobs;
  };
  connectWorker(() => void drainJobs());
  let sweptAt = lastSweepTick(clock.now());
  /** Each synced account's newest snapshot and the issue its last sync left, one line each. */
  const syncSummary = async (): Promise<ReadonlyArray<string>> => {
    const rows = await options.exec(
      `SELECT a.label, a.sync_issue, s.taken_at, s.total_usd FROM accounts a
       LEFT JOIN LATERAL (SELECT taken_at, total_usd FROM snapshots WHERE account_id = a.id
         ORDER BY taken_at DESC, seq DESC LIMIT 1) s ON true
       WHERE a.user_id = ? AND a.connector_id <> 'manual' ORDER BY a.label`,
      userId,
    );
    return rows.map((row) => {
      const total = Number(row.total_usd ?? 0).toFixed(2);
      const taken = row.taken_at === null ? "never" : new Date(Number(row.taken_at)).toISOString();
      const issue = row.sync_issue === null ? "" : ` · issue ${String(row.sync_issue)}`;
      return `${String(row.label)}: ${total} USD as of ${taken}${issue}`;
    });
  };

  const host: AssistantHost = makeAssistantHost();
  attachAssistant(host);
  const bot = await Effect.runPromise(host.bot(userId));
  if (options.skipIntro === true) await Effect.runPromise(bot.cancel(FIRST_RUN_ID));

  const seenRuns = new Set<string>();
  const newRuns = async (): Promise<ReadonlyArray<RunReport>> => {
    const runs = (await Effect.runPromise(store.runs(userId, RECENT_RUNS))).toReversed();
    const fresh = runs.filter((run) => !seenRuns.has(run.id));
    if (fresh.length === 0) return [];
    const messages = await Effect.runPromise(store.messages(userId));
    return fresh.map((run) => {
      seenRuns.add(run.id);
      const report: RunReport = {
        id: run.id,
        kind: run.kind,
        status: run.status,
        summary: run.summary,
        error: run.error,
        toolCalls: run.toolCalls,
        messages: messages
          .filter((message) => run.messageIds.includes(message.id))
          .map(({ to, text, status, system }) => ({ to, text, status, system })),
      };
      record({ type: "run", at: clock.now(), run: report });
      return report;
    });
  };
  await newRuns();

  // Runs what is due, as the host's tick would, on bench time; a kick during a drain runs another.
  let draining: Promise<void> | undefined;
  let again = false;
  const kick = (): void => {
    if (draining !== undefined) {
      again = true;
      return;
    }
    draining = (async () => {
      do {
        again = false;
        await Effect.runPromise(
          host.wake(userId).pipe(Effect.provideService(Clock.Clock, clock.effectClock)),
        );
      } while (again);
    })().finally(() => {
      draining = undefined;
    });
  };

  // While a run goes on without asking the model, the rest of the world keeps moving: queued jobs
  // run, and a short sleep on bench time (a tool waiting for a sync) passes once all else is still.
  let pumping = false;
  const pump = async (running: Promise<void>): Promise<void> => {
    if (pumping) return;
    pumping = true;
    let done = false;
    void running.finally(() => {
      done = true;
    });
    try {
      while (!done && gate.pending() === undefined) {
        await drainJobs();
        await realPause(IDLE_REAL_MS);
        if (done || gate.inFlight() > 0 || jobs !== undefined) continue;
        const wakeAt = clock.nextWake();
        if (wakeAt === undefined || wakeAt - clock.now() > AUTO_ADVANCE_MAX_MS) continue;
        clock.advance(wakeAt - clock.now());
        record({ type: "clock", at: clock.now(), to: clock.now() });
      }
    } finally {
      pumping = false;
    }
  };

  let lastRequest: ModelRequest | undefined;
  const settle = async (): Promise<Outcome> => {
    const running = draining;
    if (running !== undefined) void pump(running);
    const waitingFor =
      gate.pending() ??
      (running === undefined
        ? undefined
        : await Promise.race([gate.nextCall(), running.then(() => undefined)]));
    const ended = await newRuns();
    if (waitingFor === undefined) return { at: clock.now(), ended };
    const newRun = waitingFor.messages.length === 1;
    if (waitingFor !== lastRequest)
      record({ type: "request", at: clock.now(), request: waitingFor });
    lastRequest = waitingFor;
    return { at: clock.now(), waiting: { request: waitingFor, newRun }, ended };
  };

  let telegramUpdate = 0;
  /** An update from a Telegram chat, posted to the hook Telegram was given, with its secret. */
  const postTelegram = async (text: string, chat: number): Promise<number> => {
    const hook = channels.hook();
    if (hook === undefined)
      throw new BenchInputError("Telegram has no webhook: channel connect telegram first");
    const { POST: post } = (
      TelegramRoute.options as unknown as {
        server: {
          handlers: {
            POST: (ctx: { params: { hook: string }; request: Request }) => Promise<Response>;
          };
        };
      }
    ).server.handlers;
    telegramUpdate += 1;
    const response = await post({
      params: { hook: new URL(hook.url).pathname.split("/").at(-1) ?? "" },
      request: new Request(hook.url, {
        method: "POST",
        headers: { [TELEGRAM_SECRET_HEADER]: hook.secret, "content-type": "application/json" },
        body: JSON.stringify({
          update_id: telegramUpdate,
          message: {
            message_id: telegramUpdate,
            from: { id: chat, is_bot: false, first_name: "Owner" },
            chat: { id: chat, first_name: "Owner", type: "private" },
            date: Math.floor(clock.now() / 1_000),
            text,
          },
        }),
      }),
    });
    return response.status;
  };

  /** Connects a channel as the owner would, proving Telegram and email the way the owner does. */
  const connectChannel = async (kind: string, url?: string, secret?: string): Promise<string> => {
    if (kind === "telegram") {
      const saved = await runForUser(
        userId,
        handleConnectTelegram({ token: BENCH_TELEGRAM_TOKEN }),
      );
      if (!saved.saved) return `Telegram refused the token: ${saved.detail}`;
      const status = await postTelegram(`/start ${saved.code}`, BENCH_OWNER_CHAT);
      return `@${saved.bot} saved; chat ${BENCH_OWNER_CHAT} sent the code (HTTP ${status}).`;
    }
    if (kind === "email") {
      const started = await runForUser(userId, handleConnectEmail());
      if (!started.sent) return `The code could not be sent: ${started.detail}`;
      const confirmed = await runForUser(
        userId,
        handleConfirmEmail({ code: channels.lastEmailCode() ?? "" }),
      );
      return confirmed.linked
        ? `A code went to ${started.address}; typed back, email is linked.`
        : `A code went to ${started.address}; typed back, it was refused (${confirmed.why}).`;
    }
    if (kind !== "webhook") throw new BenchInputError("channel kind is telegram, email or webhook");
    const parsed = ConnectWebhookInput.safeParse({ url: url ?? BENCH_WEBHOOK_URL, secret });
    if (!parsed.success) throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
    try {
      await runForUser(userId, handleConnectWebhook(parsed.data));
      return `${parsed.data.url} saved${parsed.data.secret ? ", signed" : ""}.`;
    } catch (error) {
      return `Refused: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const refuseWhileWaiting = (what: string) => {
    if (gate.pending() !== undefined)
      throw new BenchInputError(`a model call is waiting for your answer; respond before ${what}`);
  };

  return {
    userId,
    now: clock.now,

    /** The owner writes, as the page's send box does; `flags` go into the handler's input as is. */
    owner: async (text: string, flags: Record<string, unknown> = {}) => {
      const parsed = SendMessageInput.safeParse({ ...flags, text });
      if (!parsed.success) throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
      const ignored = Object.keys(flags).filter((key) => !(key in parsed.data));
      clock.advance(STEP_MS);
      record({ type: "owner", at: clock.now(), text, flags });
      await runForUser(userId, handleSendMessage(parsed.data));
      kick();
      return { ignored, ...(await settle()) };
    },

    /** The owner on the Channels screen, through its handlers. */
    channel: async (
      action: ChannelAction,
      kind: string,
      flags: { readonly url?: string | undefined; readonly secret?: string | undefined } = {},
    ): Promise<string> => {
      refuseWhileWaiting(`channel ${action}`);
      clock.advance(STEP_MS);
      let outcome: string;
      if (action === "connect") outcome = await connectChannel(kind, flags.url, flags.secret);
      else {
        const parsed = ChannelKindInput.safeParse({ kind });
        if (!parsed.success)
          throw new BenchInputError("channel kind is telegram, email or webhook");
        if (action === "test") {
          const sent = await runForUser(
            userId,
            handleTestChannel({ kind: parsed.data.kind, text: "A test from the bench." }),
          );
          outcome = sent.ok ? "Test delivered." : `Test not delivered: ${sent.detail}`;
        } else if (action === "default") {
          await runForUser(userId, handleSetDefaultChannel(parsed.data));
          outcome = `${kind} is the default.`;
        } else {
          await runForUser(userId, handleDisconnectChannel(parsed.data));
          outcome = `${kind} disconnected.`;
        }
      }
      record({ type: "channel", at: clock.now(), action, kind, outcome });
      return outcome;
    },

    /**
     * The owner on the MCP servers screen: `add` connects a server (the canned news server and its
     * token unless others are given), `test` lists its tools again, `on` / `off` / `remove`.
     */
    mcpServer: async (
      action: McpAction,
      name: string,
      flags: { readonly url?: string | undefined; readonly token?: string | undefined } = {},
    ): Promise<string> => {
      refuseWhileWaiting(`mcp ${action}`);
      clock.advance(STEP_MS);
      const shown = (server: {
        readonly tools: ReadonlyArray<{ readonly name: string }>;
        readonly checkError: string | null;
      }) =>
        server.checkError === null
          ? `tools: ${server.tools.map((tool) => tool.name).join(", ") || "none"}`
          : `check failed: ${server.checkError}`;
      let outcome: string;
      if (action === "add") {
        const parsed = AddMcpServerInput.safeParse({
          name,
          url: flags.url ?? BENCH_MCP_URL,
          token: flags.token ?? BENCH_MCP_TOKEN,
        });
        if (!parsed.success)
          throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
        const added = await runForUser(userId, handleAddMcpServer(parsed.data));
        outcome = `${name} added, off until enabled; ${shown(added)}.`;
      } else {
        const parsed = McpServerNameInput.safeParse({ name });
        if (!parsed.success)
          throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
        if (action === "test")
          outcome = `${name}: ${shown(await runForUser(userId, handleCheckMcpServer(parsed.data)))}.`;
        else if (action === "remove") {
          await runForUser(userId, handleRemoveMcpServer(parsed.data));
          outcome = `${name} removed.`;
        } else {
          await runForUser(userId, handleSetMcpServerEnabled({ name, enabled: action === "on" }));
          outcome = `${name} ${action}.`;
        }
      }
      record({ type: "mcp", at: clock.now(), action, name, outcome });
      return outcome;
    },

    /** The owner writes in a Telegram chat; Telegram posts it to the app as production's would. */
    telegram: async (text: string, chat = BENCH_OWNER_CHAT) => {
      refuseWhileWaiting("telegram");
      clock.advance(STEP_MS);
      const status = await postTelegram(text, chat);
      record({ type: "telegram", at: clock.now(), chat, text, status });
      kick();
      return { status, ...(await settle()) };
    },

    /** The host's first pass after the owner set the assistant up: the introduction, if owed. */
    begin: async () => {
      kick();
      return settle();
    },

    /** Runs whatever is due now, as the host's next tick would. */
    wake: async () => {
      refuseWhileWaiting("waking");
      record({ type: "wake", at: clock.now() });
      await drainJobs();
      kick();
      return settle();
    },

    /**
     * Moves bench time. The background catches up as a restarted server would: the hourly sweep
     * runs once if a tick was passed, and its sync rounds and the jobs after them run. The
     * assistant's wake-ups wait for `wake`.
     */
    clock: async (deltaMs: number) => {
      refuseWhileWaiting("moving the clock");
      if (!(deltaMs > 0)) throw new BenchInputError("the clock only moves forward");
      clock.advance(deltaMs);
      // A move given since the last clock move is the market the clock arrives at, so a later 24h
      // change compares it with the price before it, not with itself.
      for (const quote of moved) quote.at = clock.now();
      moved.clear();
      record({ type: "clock", at: clock.now(), to: clock.now() });
      const tick = lastSweepTick(clock.now());
      let swept: ReadonlyArray<string> | undefined;
      if (tick > sweptAt) {
        sweptAt = tick;
        await runBackground(fanOutAllUsers([userId]));
        await drainJobs();
        swept = await syncSummary();
        record({ type: "sweep", at: clock.now(), accounts: swept });
      } else await drainJobs();
      const due = (await Effect.runPromise(store.events(userId, { status: "pending" }))).filter(
        (event) => event.dueAt <= clock.now(),
      );
      return { at: clock.now(), due, swept };
    },

    /**
     * The market moves: the canned exchange and price source quote each coin given at that price
     * from now on, its 24h move taken against its quote a day before. Folio sees it only when a
     * sync and the price job after it ask: the hourly sweep, or a refresh.
     */
    prices: async (moves: Readonly<Record<string, number>>) => {
      const unknown = Object.keys(moves).filter((symbol) => !quotes.has(symbol));
      if (unknown.length > 0)
        throw new BenchInputError(
          `unknown coin(s) ${unknown.join(", ")}; the seed has ${[...quotes.keys()].join(", ")}`,
        );
      const now = clock.now();
      for (const [symbol, usd] of Object.entries(moves)) {
        const quote = { at: now, usd };
        quotes.get(symbol)?.push(quote);
        moved.add(quote);
      }
      const quoted = [...market.bySymbol()].map(([symbol, quote]) => ({ symbol, ...quote }));
      record({ type: "prices", at: now, quotes: quoted });
      return quoted;
    },

    /** What one synced account holds from now on, as its upstream will answer the next sync. */
    balance: (account: string, symbol: string, amount: number) => {
      const held = book.get(account);
      if (held === undefined)
        throw new BenchInputError(
          `no synced account "${account}"; the seed has ${[...book.keys()].join(", ")}`,
        );
      if (!quotes.has(symbol))
        throw new BenchInputError(
          `unknown coin ${symbol}; the seed has ${[...quotes.keys()].join(", ")}`,
        );
      if (!(amount >= 0)) throw new BenchInputError("an amount is zero or more");
      held.holdings = [
        ...held.holdings.filter(
          (holding) => holding.symbol !== symbol || holding.protocol !== undefined,
        ),
        ...(amount > 0 ? [{ symbol, amount }] : []),
      ];
      record({ type: "balance", at: clock.now(), account, symbol, amount });
      return held.holdings;
    },

    /** The owner's hand on a task, as the Tasks tab's buttons; `run` lets it run at once. */
    task: async (action: TaskAction, id: string) => {
      refuseWhileWaiting(`${action}ning a task`);
      const parsed = TaskInput.safeParse({ id });
      if (!parsed.success) throw new BenchInputError("task needs an id");
      clock.advance(STEP_MS);
      record({ type: "task", at: clock.now(), action, id });
      await runForUser(userId, TASK_ACTIONS[action](parsed.data));
      if (action !== "run") return { at: clock.now(), ended: [] };
      kick();
      return settle();
    },

    /** The model call waiting on the driver, exactly as the production brain sent it. */
    request: (): ModelRequest => {
      const pending = gate.pending();
      if (pending === undefined) throw new BenchInputError("no model call is waiting");
      return pending;
    },

    respond: async (raw: string): Promise<Answered> => {
      const asked = gate.pending();
      if (asked === undefined) throw new BenchInputError("no model call is waiting");
      const reply = parseReply(raw);
      clock.advance(STEP_MS);
      record({ type: "response", at: clock.now(), reply });
      const ids = gate.answer(reply);
      const outcome = await settle();
      const next = outcome.waiting;
      const sameRun = next !== undefined && !next.newRun;
      // The model's own turn sits right after what it was asked, or continues the assistant turn
      // it was asked to (after a search the provider ran alone); what follows is new to it.
      const turnAt =
        asked.messages.at(-1)?.role === "assistant"
          ? asked.messages.length
          : asked.messages.length + 1;
      const appended = sameRun ? next.request.messages.slice(turnAt) : [];
      const blocks = appended.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter(isToolResult) : [],
      );
      // The run's record lists this answer's calls last, finish aside.
      const recorded = [...(outcome.ended.at(-1)?.toolCalls ?? [])];
      const unsent = (reply.calls ?? []).filter((call) => call.name !== FINISH_CALL);
      const tail = recorded.slice(Math.max(0, recorded.length - unsent.length));
      const results: Array<ToolResult> = (reply.calls ?? []).map((call, index) => {
        const block = blocks.find((candidate) => candidate.tool_use_id === ids[index]);
        const done = call.name === FINISH_CALL ? undefined : tail[unsent.indexOf(call)];
        const searched = gate.searched(ids[index] ?? "");
        if (searched !== undefined)
          return {
            name: call.name,
            input: call.input,
            content: `(run by the provider) ${JSON.stringify(searched)}`,
            isError: false,
          };
        return block === undefined
          ? {
              name: call.name,
              input: call.input,
              ...(done?.name === call.name && { ran: done.ok ? "ok" : "failed" }),
            }
          : {
              name: call.name,
              input: call.input,
              content: textOf(block.content),
              isError: block.is_error === true,
            };
      });
      const others = appended.flatMap((message) => {
        const parts = Array.isArray(message.content)
          ? message.content.filter((block) => !isToolResult(block))
          : [message.content];
        return parts.length === 0 ? [] : [{ role: message.role, text: textOf(parts) }];
      });
      return { ...outcome, results, appended: others };
    },

    /** The owner answers a request the assistant made. */
    answer: async (id: string, decision: "approve" | "deny", note?: string) => {
      const input = AnswerApprovalInput.parse({ id, decision, note });
      clock.advance(STEP_MS);
      record({ type: "answer", at: clock.now(), id, decision });
      const { result } = await runForUser(userId, handleAnswerApproval(input));
      kick();
      return { result, ...(await settle()) };
    },

    /** The owner edits one memory on the manage screen; what is not given stays as it was. */
    memoryEdit: async (
      id: string,
      text: string,
      change: { readonly importance?: number; readonly expiresAt?: number | null },
    ) => {
      const { memories } = await runForUser(userId, handleGetMemory({}));
      const existing = memories.find((memory) => memory.id === id);
      if (existing === undefined) throw new BenchInputError(`no memory ${id}`);
      const parsed = UpdateMemoryInput.safeParse({
        id,
        text,
        importance: change.importance ?? existing.importance,
        expiresAt: change.expiresAt === undefined ? existing.expiresAt : change.expiresAt,
      });
      if (!parsed.success) throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
      clock.advance(STEP_MS);
      record({ type: "memory", at: clock.now(), action: "edit", id, text });
      await runForUser(userId, handleUpdateMemory(parsed.data));
    },

    /** The owner takes a pin down, on the Overview or the Pins tab. */
    pinDismiss: async (key: string) => {
      const parsed = DismissPinInput.safeParse({ key });
      if (!parsed.success) throw new BenchInputError("pin dismiss needs a pin key");
      const pins = await runForUser(userId, handleGetPins());
      if (!pins.some((pin) => pin.key === key)) throw new BenchInputError(`no pin ${key}`);
      clock.advance(STEP_MS);
      record({ type: "pin", at: clock.now(), action: "dismiss", key });
      await runForUser(userId, handleDismissPin(parsed.data));
    },

    /** The owner opens or downloads one of the assistant's files on the Data tab. */
    fileRead: async (path: string): Promise<string> => {
      const parsed = FilePathInput.safeParse({ path });
      if (!parsed.success) throw new BenchInputError(`not a file path: ${path}`);
      const files = await runForUser(userId, handleGetFiles());
      if (!files.some((file) => file.path === path)) throw new BenchInputError(`no file ${path}`);
      record({ type: "file", at: clock.now(), action: "read", path });
      return (await runForUser(userId, handleGetFile(parsed.data))).content;
    },

    /** The owner deletes one of the assistant's files on the Data tab; the next run is told. */
    fileDelete: async (path: string) => {
      const parsed = FilePathInput.safeParse({ path });
      if (!parsed.success) throw new BenchInputError(`not a file path: ${path}`);
      const files = await runForUser(userId, handleGetFiles());
      if (!files.some((file) => file.path === path)) throw new BenchInputError(`no file ${path}`);
      clock.advance(STEP_MS);
      record({ type: "file", at: clock.now(), action: "delete", path });
      await runForUser(userId, handleDeleteFile(parsed.data));
    },

    /** The owner deletes one memory on the manage screen. */
    memoryDelete: async (id: string) => {
      const parsed = DeleteMemoryInput.safeParse({ id });
      if (!parsed.success) throw new BenchInputError("memory delete needs an id");
      clock.advance(STEP_MS);
      record({ type: "memory", at: clock.now(), action: "delete", id });
      await runForUser(userId, handleDeleteMemory(parsed.data));
    },

    /**
     * The owner changes a skill on the manage screen: new text (`body` replaces, `append` adds a
     * line), a new name or description; what is not given stays as it was.
     */
    skillEdit: async (
      id: string,
      change: {
        readonly body?: string;
        readonly append?: string;
        readonly name?: string;
        readonly description?: string;
      },
    ) => {
      const existing = (await runForUser(userId, handleGetSkills())).find((s) => s.id === id);
      if (existing === undefined) throw new BenchInputError(`no skill ${id}`);
      const body = change.body ?? existing.body;
      const parsed = SaveSkillInput.safeParse({
        id,
        name: change.name ?? existing.name,
        description: change.description ?? existing.description,
        body: change.append === undefined ? body : `${body}\n${change.append}`,
      });
      if (!parsed.success) throw new BenchInputError(parsed.error.issues[0]?.message ?? "invalid");
      clock.advance(STEP_MS);
      record({ type: "skill", at: clock.now(), action: "edit", id, detail: parsed.data.body });
      await runForUser(userId, handleSaveSkill(parsed.data));
    },

    /** The owner deletes, enables, disables or restores a skill on the manage screen. */
    skillAction: async (
      action: "delete" | "enable" | "disable" | "restore",
      id: string,
      version?: number,
    ) => {
      clock.advance(STEP_MS);
      record({
        type: "skill",
        at: clock.now(),
        action,
        id,
        ...(version !== undefined && { detail: `version ${version}` }),
      });
      if (action === "delete") await runForUser(userId, handleDeleteSkill({ id }));
      else if (action === "restore") {
        if (version === undefined) throw new BenchInputError("skill restore needs a version");
        await runForUser(userId, handleRestoreSkill({ id, version }));
      } else await runForUser(userId, handleSetSkillEnabled({ id, enabled: action === "enable" }));
    },

    /** The provider's web search finds this page from now on, for a query naming any word of it. */
    search: (url: string, title: string) => {
      if (URL.parse(url) === null) throw new BenchInputError(`not a URL: ${url}`);
      searchIndex.push({ url, title });
      record({ type: "search", at: clock.now(), url, title });
    },

    /** The web answers `url` with this page from now on. */
    page: (url: string, body: string, contentType: string) => {
      if (URL.parse(url) === null) throw new BenchInputError(`not a URL: ${url}`);
      pages.set(url, { body, contentType });
      record({ type: "page", at: clock.now(), url, contentType, chars: body.length });
    },

    /** What the owner could see now, and what the assistant keeps. */
    state: async () => {
      const [
        status,
        conversation,
        journal,
        memory,
        skills,
        docs,
        events,
        messages,
        tasks,
        accounts,
        series,
        pins,
        channelsView,
        files,
        mcpServers,
      ] = await Promise.all([
        runForUser(userId, handleGetAssistantStatus()),
        runForUser(userId, handleGetConversation({ limit: RECENT_RUNS })),
        runForUser(userId, handleGetTimeline({ limit: JOURNAL_ENTRIES })),
        runForUser(userId, handleGetMemory({})),
        runForUser(userId, handleGetSkills()),
        Effect.runPromise(store.docs(userId)),
        Effect.runPromise(store.events(userId, { status: "pending" })),
        Effect.runPromise(store.messages(userId)),
        runForUser(userId, handleGetTasks()),
        syncSummary(),
        runForUser(userId, handleGetSeries()),
        runForUser(userId, handleGetPins()),
        runForUser(userId, handleGetChannels()),
        runForUser(userId, handleGetFiles()),
        runForUser(userId, handleGetMcpServers()),
      ]);
      return {
        at: clock.now(),
        status,
        conversation,
        journal,
        memories: memory.memories,
        skills,
        // Skills are listed on their own; the rest is what the screens do not show.
        docs: docs.filter((doc) => doc.namespace !== SKILLS_NAMESPACE),
        tasks: tasks.tasks,
        series,
        files,
        pins,
        accounts,
        scheduled: events,
        outbox: messages.filter((message) => message.status !== "sent"),
        channels: channelsView,
        delivered: channels.delivered(),
        mcpServers,
        mcpCalls: mcp.calls(),
        waiting: gate.pending() !== undefined,
      };
    },

    sql: (text: string) => options.readOnly(text),

    log: (): ReadonlyArray<LogEntry> => log,

    close: async () => {
      if (gate.pending() !== undefined) await Effect.runPromise(bot.stop);
      await draining;
      connectWorker(() => {});
      await jobs;
      globalThis.fetch = previousFetch;
      if (previousBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previousBaseUrl;
      clock.restore();
    },
  };
};

export type Bench = Awaited<ReturnType<typeof openBench>>;
export type BenchState = Awaited<ReturnType<Bench["state"]>>;
