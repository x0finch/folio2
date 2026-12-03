import { type BotMessage, FIRST_RUN_ID, type RunRecord } from "@folio/bot";
import { SKILLS_NAMESPACE } from "@folio/bot/capabilities";
import { Clock, Effect } from "effect";
import {
  AnswerApprovalInput,
  handleAnswerApproval,
  handleGetConversation,
  handleGetTimeline,
  handleSendMessage,
  SendMessageInput,
} from "@/lib/server/assistant/conversation";
import { type AssistantHost, makeAssistantHost } from "@/lib/server/assistant/host";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import {
  DeleteMemoryInput,
  handleDeleteMemory,
  handleGetMemory,
  handleUpdateMemory,
  UpdateMemoryInput,
} from "@/lib/server/assistant/memory";
import { handleSetDefaultModel } from "@/lib/server/assistant/models";
import { DEFAULT_TIME_ZONE } from "@/lib/server/assistant/readiness";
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
import { attachAssistant } from "@/lib/server/platform/assistant";
import { runForUser } from "@/lib/server/runtime";
import { type BenchClock, installBenchClock } from "./bench-clock";
import {
  BENCH_MODEL_ORIGIN,
  BENCH_MODEL_REF,
  type CannedPage,
  type CannedPrice,
  type DriverReply,
  type ModelGate,
  type ModelRequest,
  makeModelGate,
  type ToolCall,
} from "./model-gate";
import { SEED_COINS, SEED_PRICES, seedPortfolio } from "./seed";

// One bench session: a seeded owner, the production assistant host on the production brain, and
// the model provider replaced by whoever drives the bench. Each command returns what it did as
// data; `render.ts` turns that into what the driver reads.

const BENCH_USER = "bench-owner";
/** What a model call, an owner's action or an answer costs in bench time. */
export const STEP_MS = 1_000;
const RECENT_RUNS = 50;
const JOURNAL_ENTRIES = 20;
const BENCH_KEY = "sk-ant-bench-driver-0000";
const DAY_MS = 86_400_000;
const PERCENT = 100;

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
  | { readonly type: "request"; readonly at: number; readonly request: ModelRequest }
  | { readonly type: "response"; readonly at: number; readonly reply: DriverReply }
  | { readonly type: "run"; readonly at: number; readonly run: RunReport };

export class BenchInputError extends Error {}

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
  // The market as the canned price source answers it; `prices` moves it.
  const market: Record<string, CannedPrice> = { ...SEED_PRICES };
  const quotes = new Map(
    Object.entries(SEED_COINS).map(([symbol, coin]) => [
      symbol,
      [
        { at: options.startAt - DAY_MS, usd: coin.dayBefore },
        { at: options.startAt, usd: coin.usd },
      ],
    ]),
  );
  // Pages the web answers with, by exact URL; `page` sets one.
  const pages = new Map<string, CannedPage>();
  const gate: ModelGate = makeModelGate({
    passthrough: previousFetch,
    allowHosts: options.allowHosts ?? [],
    prices: market,
    pages,
    now: clock.now,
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

  let lastRequest: ModelRequest | undefined;
  const settle = async (): Promise<Outcome> => {
    const running = draining;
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

    /** The host's first pass after the owner set the assistant up: the introduction, if owed. */
    begin: async () => {
      kick();
      return settle();
    },

    /** Runs whatever is due now, as the host's next tick would. */
    wake: async () => {
      refuseWhileWaiting("waking");
      record({ type: "wake", at: clock.now() });
      kick();
      return settle();
    },

    /** Moves bench time; nothing runs until `wake`. */
    clock: async (deltaMs: number) => {
      refuseWhileWaiting("moving the clock");
      if (!(deltaMs > 0)) throw new BenchInputError("the clock only moves forward");
      clock.advance(deltaMs);
      record({ type: "clock", at: clock.now(), to: clock.now() });
      const due = (await Effect.runPromise(store.events(userId, { status: "pending" }))).filter(
        (event) => event.dueAt <= clock.now(),
      );
      return { at: clock.now(), due };
    },

    /**
     * The market moves: each coin is quoted now at the price given (else at its last one), as the
     * price job would store it, and its 24h move is taken against its quote a day before.
     */
    prices: async (moves: Readonly<Record<string, number>>) => {
      const unknown = Object.keys(moves).filter((symbol) => !quotes.has(symbol));
      if (unknown.length > 0)
        throw new BenchInputError(
          `unknown coin(s) ${unknown.join(", ")}; the seed has ${[...quotes.keys()].join(", ")}`,
        );
      const now = clock.now();
      const quoted: Array<{ symbol: string; usd: number; change24hPct: number }> = [];
      for (const [symbol, series] of quotes) {
        const usd = moves[symbol] ?? series.at(-1)?.usd ?? 0;
        series.push({ at: now, usd });
        const before = series.filter((quote) => quote.at <= now - DAY_MS).at(-1) ??
          series.at(0) ?? { usd };
        const change24hPct = before.usd > 0 ? (usd / before.usd - 1) * PERCENT : 0;
        const coin = SEED_COINS[symbol]?.coin ?? symbol;
        market[coin] = { usd, change24hPct };
        await options.exec(
          "UPDATE tokens SET unit_price = ?, change_24h = ?, price_as_of = ? WHERE symbol = ?",
          usd,
          change24hPct,
          now,
          symbol,
        );
        quoted.push({ symbol, usd, change24hPct });
      }
      record({ type: "prices", at: now, quotes: quoted });
      return quoted;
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
      // The model's own turn sits right after what it was asked; what follows is new to it.
      const appended = sameRun ? next.request.messages.slice(asked.messages.length + 1) : [];
      const blocks = appended.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter(isToolResult) : [],
      );
      const results: Array<ToolResult> = (reply.calls ?? []).map((call, index) => {
        const block = blocks.find((candidate) => candidate.tool_use_id === ids[index]);
        return block === undefined
          ? { name: call.name, input: call.input }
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

    /** The web answers `url` with this page from now on. */
    page: (url: string, body: string, contentType: string) => {
      if (URL.parse(url) === null) throw new BenchInputError(`not a URL: ${url}`);
      pages.set(url, { body, contentType });
      record({ type: "page", at: clock.now(), url, contentType, chars: body.length });
    },

    /** What the owner could see now, and what the assistant keeps. */
    state: async () => {
      const [status, conversation, journal, memory, skills, docs, events, messages] =
        await Promise.all([
          runForUser(userId, handleGetAssistantStatus()),
          runForUser(userId, handleGetConversation({ limit: RECENT_RUNS })),
          runForUser(userId, handleGetTimeline({ limit: JOURNAL_ENTRIES })),
          runForUser(userId, handleGetMemory({})),
          runForUser(userId, handleGetSkills()),
          Effect.runPromise(store.docs(userId)),
          Effect.runPromise(store.events(userId, { status: "pending" })),
          Effect.runPromise(store.messages(userId)),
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
        scheduled: events,
        outbox: messages.filter((message) => message.status !== "sent"),
        waiting: gate.pending() !== undefined,
      };
    },

    sql: (text: string) => options.readOnly(text),

    log: (): ReadonlyArray<LogEntry> => log,

    close: async () => {
      if (gate.pending() !== undefined) await Effect.runPromise(bot.stop);
      await draining;
      globalThis.fetch = previousFetch;
      if (previousBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previousBaseUrl;
      clock.restore();
    },
  };
};

export type Bench = Awaited<ReturnType<typeof openBench>>;
export type BenchState = Awaited<ReturnType<Bench["state"]>>;
