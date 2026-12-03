import type { BotEvent } from "@folio/bot";
import { describeRepeat, describeTaskRepeat } from "@folio/bot/capabilities";
import type { ModelRequest } from "./model-gate";
import type { Answered, BenchState, LogEntry, Outcome, RunReport, ToolResult } from "./session";

// Plain text for the driver and markdown for a reviewer. Nothing here decides anything: it lays
// out what a command returned, and leaves nothing of a request out.

const KNOWN_REQUEST_KEYS = new Set(["system", "tools", "messages"]);
const SERIES_POINTS_SHOWN = 10;

const iso = (at: number): string => new Date(at).toISOString().replace(".000Z", "Z");

// Swedish formatting is ISO order (2026-12-03 10:12); the weekday is English.
const local = (at: number, timeZone: string): string => {
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short" }).format(at);
  const stamp = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  return `${weekday} ${stamp} ${timeZone}`;
};

// A run's messages are read the moment it ends, before the outbox has delivered them.
const deliveryOf = (status: string): string =>
  status === "pending" || status === "sending" ? "queued for delivery" : status;

const repeatOf = (event: BotEvent, timeZone: string): string => {
  const repeats = describeRepeat(event, timeZone);
  return repeats === undefined ? "" : `, repeats ${repeats}`;
};

const pretty = (value: unknown): string => JSON.stringify(value, null, 2);

const systemText = (system: ModelRequest["system"]): string => {
  if (system === undefined) return "(none)";
  if (typeof system === "string") return system;
  return system.map((block) => block.text ?? pretty(block)).join("\n\n");
};

const block = (part: unknown): string => {
  if (typeof part === "string") return part;
  if (typeof part !== "object" || part === null) return pretty(part);
  const value = part as Record<string, unknown>;
  switch (value.type) {
    case "text":
      return String(value.text);
    case "tool_use":
      return `[tool call ${String(value.id)}] ${String(value.name)} ${JSON.stringify(value.input)}`;
    case "tool_result": {
      const content = Array.isArray(value.content)
        ? value.content.map(block).join("\n")
        : typeof value.content === "string"
          ? value.content
          : pretty(value.content);
      const failed = value.is_error === true ? " (error)" : "";
      return `[tool result ${String(value.tool_use_id)}${failed}] ${content}`;
    }
    default:
      return pretty(value);
  }
};

const messageText = (content: unknown): string =>
  Array.isArray(content) ? content.map(block).join("\n") : block(content);

const renderMessages = (messages: ModelRequest["messages"], from = 0): string =>
  messages
    .slice(from)
    .map(
      (message, index) => `[${from + index + 1}] ${message.role}:\n${messageText(message.content)}`,
    )
    .join("\n\n");

const renderTools = (tools: ModelRequest["tools"]): string =>
  (tools ?? [])
    .map(
      (tool) =>
        `--- ${tool.name} ---\n${tool.description ?? "(no description)"}\ninput schema: ${JSON.stringify(tool.input_schema)}`,
    )
    .join("\n\n");

const otherKeys = (request: ModelRequest): string =>
  Object.entries(request)
    .filter(([key]) => !KNOWN_REQUEST_KEYS.has(key))
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(" · ");

/** The whole request, laid out; `--json` prints the same body raw. */
export const renderRequest = (request: ModelRequest): string =>
  [
    "MODEL CALL: the Anthropic Messages request the production brain sent. Answer with `respond`.",
    otherKeys(request),
    "",
    "=== SYSTEM ===",
    systemText(request.system),
    "",
    `=== TOOLS (${request.tools?.length ?? 0}) ===`,
    renderTools(request.tools),
    "",
    `=== MESSAGES (${request.messages.length}) ===`,
    renderMessages(request.messages),
  ].join("\n");

const renderRun = (run: RunReport): string => {
  const tools =
    run.toolCalls.length === 0
      ? "no tools"
      : run.toolCalls.map((call) => `${call.name}${call.ok ? "" : " (failed)"}`).join(", ");
  const said =
    run.messages.length === 0
      ? ["  sent nothing"]
      : run.messages.map(
          (message) =>
            `  ${message.system === true ? "system notice" : "message"} to ${message.to} (${deliveryOf(message.status)}):\n${indent(message.text, 4)}`,
        );
  return [
    `RUN ENDED ${run.id} (${run.kind}): ${run.status}${run.error ? ` - ${run.error}` : ""}`,
    `  used ${tools}`,
    `  summary for later: ${run.summary}`,
    ...said,
  ].join("\n");
};

const indent = (text: string, spaces: number): string =>
  text
    .split("\n")
    .map((line) => `${" ".repeat(spaces)}${line}`)
    .join("\n");

export const renderOutcome = (outcome: Outcome): string => {
  const lines = outcome.ended.map(renderRun);
  if (outcome.waiting !== undefined)
    lines.push(
      outcome.waiting.newRun
        ? "A NEW RUN is waiting for the model. Read it with `request`."
        : "The run continues: the next model call is waiting. Read it with `request` (or answer from the results above).",
    );
  else lines.push("Nothing is running.");
  return lines.join("\n\n");
};

const renderResult = (result: ToolResult): string => {
  const head = `${result.name} ${JSON.stringify(result.input)}`;
  if (result.content === undefined)
    return `${head}\n  -> ${result.ran === undefined ? "" : `ran ${result.ran}; `}not sent back: the run ended with this answer`;
  return `${head}\n  -> ${result.isError === true ? "ERROR " : ""}${result.content}`;
};

export const renderAnswered = (answered: Answered): string =>
  [
    ...(answered.results.length > 0
      ? ["TOOL RESULTS, as the model receives them:", ...answered.results.map(renderResult)]
      : []),
    ...answered.appended.map(
      (message) => `THE BRAIN ADDED (${message.role}):\n${indent(message.text, 2)}`,
    ),
    renderOutcome(answered),
  ].join("\n\n");

const section = (title: string, body: ReadonlyArray<string>): string =>
  [`=== ${title} ===`, ...(body.length === 0 ? ["(none)"] : body)].join("\n");

export const renderState = (state: BenchState): string => {
  const zone = state.status.timeZone;
  const when = (at: number) => local(at, zone);
  const thread = state.conversation.items.map((item) => {
    if (item.kind === "letter")
      return `[${when(item.at)}] OWNER${item.channel ? ` via ${item.channel}` : ""} (${item.status}): ${item.text}`;
    if (item.kind === "run")
      return `[${when(item.at)}] RUN ${item.trigger}${item.self ? " (by itself)" : ""} (${item.status}): ${item.calls.length === 0 ? "no tools" : item.calls.map((call) => `${call.name}${call.ok ? "" : " (failed)"}`).join(", ")}; ${item.said === 0 ? "said nothing" : `said ${item.said}`}`;
    const who = item.system ? "SYSTEM" : "ASSISTANT";
    const settled = item.approval ? ` [request ${item.approval.status}]` : "";
    const via = item.channel ? ` to ${item.channel}` : "";
    return `[${when(item.at)}] ${who}${via} (${item.status})${settled}: ${item.text}`;
  });
  const approvals = state.conversation.approvals.map(
    (approval) =>
      `${approval.id}: ${approval.tool} ${approval.args}${approval.proceedsAt === null ? "" : ` (proceeds unless declined at ${when(approval.proceedsAt)})`}${approval.expiresAt === null ? "" : ` (expires ${when(approval.expiresAt)})`}`,
  );
  const docs = state.docs.map(
    (doc) =>
      `${doc.namespace}/${doc.key} v${doc.version} (${doc.provenance}, ${when(doc.updatedAt)}):\n${indent(doc.body, 2)}`,
  );
  const journal = state.journal.map(
    (entry) =>
      `[${when(entry.at)}] ${entry.kind} (${entry.provenance}, ${entry.status}): ${entry.summary}`,
  );
  const scheduled = state.scheduled.map(
    (event) =>
      `${event.id}: ${event.kind} due ${when(event.dueAt)}${event.dueAt <= state.at ? " (due now)" : ""} (${event.provenance})${repeatOf(event, zone)}${event.text ? `: ${event.text}` : ""}`,
  );
  const memories = state.memories.map(
    (memory) =>
      `${memory.id} (importance ${memory.importance}, ${memory.source}${memory.expiresAt === null ? "" : `, until ${when(memory.expiresAt)}`}): ${memory.text}`,
  );
  const skills = state.skills.map(
    (skill) =>
      `${skill.id} "${skill.name}" v${skill.version} (${skill.enabled ? "enabled" : "disabled"}, written by ${skill.writtenBy}, ${skill.lastUsedAt === null ? "never used" : `used ${when(skill.lastUsedAt)}`}; tools ${skill.tools.join(", ") || "none"}): ${skill.description}\n${indent(skill.body, 2)}`,
  );
  const tasks = state.tasks.map((task) => {
    const next = task.nextAt === null ? "paused" : `next ${when(task.nextAt)}`;
    const memory = task.memoryText === null ? "" : `\n  serves ${task.memory}: ${task.memoryText}`;
    const skill =
      task.skill === null ? "" : `\n  follows skill ${task.skill}: ${task.skillName ?? "(gone)"}`;
    const history = task.history.map((run) => {
      const by = run.byOwner ? ", run by the owner" : "";
      const sent = run.sent.map((text) => `\n      ${text.split("\n").join("\n      ")}`).join("");
      const why = run.why === null || run.why === "" ? "" : ` (${run.why})`;
      return `\n    [${when(run.at)}] ${run.outcome}${by}${why}${sent}`;
    });
    const repeats = task.repeats === null ? "once" : describeTaskRepeat(task.repeats, zone);
    const channel = task.channel === null ? "" : `\n  delivers to ${task.channel}`;
    return `${task.id}${task.routine ? " (the system's look around)" : ""}: ${next}, repeats ${repeats}: ${task.note.split("\n")[0]}${memory}${skill}${channel}${history.length === 0 ? "\n  not run yet" : `\n  history:${history.join("")}`}`;
  });
  const series = state.series.map(
    (kept) =>
      `${kept.name} (${kept.unit}, ${kept.points} point(s)): ${kept.description}\n  source: ${kept.source}${kept.recent
        .slice(-SERIES_POINTS_SHOWN)
        .map((point) => `\n  [${when(point.at)}] ${point.value}`)
        .join("")}`,
  );
  const files = state.files.map(
    (file) =>
      `${file.path} (${file.size} B, written by the ${file.writtenBy}, ${when(file.updatedAt)})`,
  );
  const pins = state.pins.map(
    (pin) =>
      `${pin.key} (${pin.place === "overview" ? "on the Overview" : `beside ${pin.symbol ?? pin.tokenId}`}, until ${when(pin.until)}): ${pin.text}${pin.why ? `\n  why: ${pin.why}` : ""}`,
  );
  const outbox = state.outbox.map(
    (message) =>
      `${message.id} to ${message.to} (${message.status}, due ${when(message.dueAt)}): ${message.text}`,
  );
  const channels = state.channels.channels.map(
    (channel) =>
      `${channel.kind}: ${channel.state}${channel.isDefault ? " (default)" : ""}${channel.shown ? ` · ${channel.shown}` : ""}${channel.secretLast4 ? ` · secret …${channel.secretLast4}` : ""}${channel.state === "linked" ? (channel.receives ? " · two-way" : " · send only") : ""}${channel.last ? ` · last ${channel.last.status}${channel.last.reason ? ` (${channel.last.reason})` : ""}` : ""}`,
  );
  const mcpServers = state.mcpServers.map(
    (server) =>
      `${server.name}: ${server.enabled ? "on" : "off"} · ${server.url}${server.tokenLast4 ? ` · token …${server.tokenLast4}` : ""} · ${server.checkError === null ? `tools ${server.tools.map((tool) => tool.name).join(", ")}` : `check failed: ${server.checkError}`}`,
  );
  const mcpCalls = state.mcpCalls.map(
    (call) =>
      `${call.tool} ${JSON.stringify(call.args)}${call.authorized ? "" : " (refused: no token)"}`,
  );
  const delivered = state.delivered.map(
    (sent) =>
      `[${when(sent.at)}] ${sent.channel} to ${sent.to}${sent.detail ? ` (${sent.detail})` : ""}:\n${indent(sent.text, 2)}`,
  );
  return [
    `NOW ${when(state.at)} (${iso(state.at)})`,
    `assistant${state.status.name === null ? " (no name yet)" : ` named ${state.status.name}`}: ${state.status.state}${state.status.pausedBecause ? ` (${state.status.pausedBecause})` : ""} · tokens today ${state.status.tokensToday} of ${state.status.dailyTokenBudget}${state.waiting ? " · a model call is waiting" : ""}`,
    section("THREAD (as the assistant page lists it)", thread),
    section("WAITING ON THE OWNER (approve / decline <id>)", approvals),
    section("MEMORIES (memory edit / delete <id>)", memories),
    section("SKILLS (skill edit / enable / disable / delete / restore <id>)", skills),
    section("WHAT THE ASSISTANT KEEPS (documents by namespace/key)", docs),
    section("JOURNAL (newest first)", journal),
    section("TASKS (as the Tasks tab lists them; task run / pause / resume / remove <id>)", tasks),
    section("PINS (as the Overview and the Pins tab show them; pin dismiss <key>)", pins),
    section("SCHEDULED AND PENDING EVENTS (wake-ups, repeating ones included)", scheduled),
    section(`SERIES (as the Data tab lists them; the last ${SERIES_POINTS_SHOWN} points)`, series),
    section("FILES (as the Data tab lists them; file read / delete <path>)", files),
    section("SYNCED ACCOUNTS (newest snapshot)", state.accounts),
    section("OUTBOX (not yet delivered)", outbox),
    section(
      "CHANNELS (as Settings lists them; channel connect / default / test / disconnect <kind>)",
      channels,
    ),
    section(
      "WHAT REACHED THE OWNER OUTSIDE THE APP (the canned Telegram, email, webhook)",
      delivered,
    ),
    section(
      "MCP SERVERS (as Settings lists them; mcp add / test / on / off / remove <name>)",
      mcpServers,
    ),
    section("CALLS THE CANNED MCP SERVER ANSWERED", mcpCalls),
  ].join("\n\n");
};

// Four backticks: a prompt or a reply may hold a three-backtick block of its own.
const fence = (text: string): string => `\`\`\`\`\n${text}\n\`\`\`\``;

/**
 * The session for a reviewer. Each request is shown once in full where a run starts; later calls
 * of the same run show only the messages that are new, and a system prompt or tool list only when
 * it differs from the one shown before.
 */
export const renderTranscript = (log: ReadonlyArray<LogEntry>, state: BenchState): string => {
  const zone = state.status.timeZone;
  const out: Array<string> = ["# Bench transcript", ""];
  let shownSystem: string | undefined;
  let shownTools: string | undefined;
  let previous: ModelRequest | undefined;
  for (const entry of log) {
    const at = local(entry.at, zone);
    switch (entry.type) {
      case "start":
        out.push(
          `## Session started, ${at}`,
          "",
          `Owner's time zone ${entry.timeZone}; seeded accounts: ${entry.accounts.join(", ")}.`,
        );
        break;
      case "owner":
        out.push(`## Owner, ${at}`, "", `> ${entry.text.split("\n").join("\n> ")}`);
        if (Object.keys(entry.flags).length > 0)
          out.push("", `flags: ${JSON.stringify(entry.flags)}`);
        break;
      case "answer":
        out.push(`## Owner ${entry.decision}s request ${entry.id}, ${at}`);
        break;
      case "clock":
        out.push(`## Clock moved to ${at}`);
        break;
      case "wake":
        out.push(`## Wake, ${at}`);
        break;
      case "prices":
        out.push(
          `## Market quoted, ${at}`,
          "",
          entry.quotes
            .map(
              (quote) =>
                `${quote.symbol} ${quote.usd} USD (${quote.change24hPct.toFixed(2)}% in 24h)`,
            )
            .join(", "),
        );
        break;
      case "balance":
        out.push(`## ${entry.account} now holds ${entry.amount} ${entry.symbol}, ${at}`);
        break;
      case "task":
        out.push(`## Owner presses ${entry.action} on task ${entry.id}, ${at}`);
        break;
      case "pin":
        out.push(`## Owner dismisses pin ${entry.key}, ${at}`);
        break;
      case "file":
        out.push(
          `## Owner ${entry.action === "read" ? "opens" : "deletes"} file ${entry.path}, ${at}`,
        );
        break;
      case "sweep":
        out.push(`## Hourly sweep synced, ${at}`, "", ...entry.accounts.map((line) => `- ${line}`));
        break;
      case "memory":
        out.push(
          entry.action === "delete"
            ? `## Owner deletes memory ${entry.id}, ${at}`
            : `## Owner edits memory ${entry.id}, ${at}`,
          ...(entry.text === undefined ? [] : ["", `> ${entry.text}`]),
        );
        break;
      case "skill":
        out.push(
          `## Owner: skill ${entry.action} ${entry.id}, ${at}`,
          ...(entry.detail === undefined ? [] : ["", fence(entry.detail)]),
        );
        break;
      case "search":
        out.push(`## The web search finds ${entry.url} ("${entry.title}"), ${at}`);
        break;
      case "page":
        out.push(
          `## The web answers ${entry.url} (${entry.contentType}, ${entry.chars} characters), ${at}`,
        );
        break;
      case "channel":
        out.push(`## Owner: channel ${entry.action} ${entry.kind}, ${at}`, "", entry.outcome);
        break;
      case "mcp":
        out.push(`## Owner: MCP server ${entry.action} ${entry.name}, ${at}`, "", entry.outcome);
        break;
      case "telegram":
        out.push(
          `## Owner, from Telegram chat ${entry.chat}, ${at}`,
          "",
          `> ${entry.text.split("\n").join("\n> ")}`,
          "",
          `Telegram posted it to the app: HTTP ${entry.status}.`,
        );
        break;
      case "request": {
        const { request } = entry;
        const system = systemText(request.system);
        const tools = renderTools(request.tools);
        const continues =
          previous !== undefined && request.messages.length > previous.messages.length;
        out.push(`### Model call, ${at}`, "", otherKeys(request), "");
        out.push(
          system === shownSystem
            ? "System prompt: unchanged."
            : `System prompt:\n\n${fence(system)}`,
        );
        out.push(
          "",
          tools === shownTools
            ? "Tools: unchanged."
            : `Tools (${request.tools?.length ?? 0}):\n\n${fence(tools)}`,
        );
        const from = continues && previous ? previous.messages.length : 0;
        out.push(
          "",
          from === 0 ? "Messages:" : `New messages (after the ${from} shown before):`,
          "",
          fence(renderMessages(request.messages, from)),
        );
        shownSystem = system;
        shownTools = tools;
        previous = request;
        break;
      }
      case "response":
        out.push(`### Driver answered, ${at}`, "", fence(pretty(entry.reply)));
        break;
      case "run":
        out.push(fence(renderRun(entry.run)));
        break;
    }
    out.push("");
  }
  out.push("## Final state", "", fence(renderState(state)));
  return out.join("\n");
};
