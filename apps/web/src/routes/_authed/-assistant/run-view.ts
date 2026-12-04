import type { ConversationItem } from "@/lib/queries/assistant";

// How the thread says what a run did: each tool's call in plain words, counted, and how the run
// ended. Pure, so it is tested without rendering.

export type RunItem = Extract<ConversationItem, { kind: "run" }>;
export type RunCall = RunItem["calls"][number];

/** Which picture a call's row carries (the activity list's trace kinds). */
type ToolIcon = "read" | "write" | "run" | "message" | "thinking" | "tool";

/** A phrase key under `Bot.tool`; each takes `{count}`, and `used` also `{tool}`. */
type ToolPhrase =
  | "holdings"
  | "history"
  | "prices"
  | "pages"
  | "searchedWeb"
  | "readFiles"
  | "wroteFiles"
  | "deletedFiles"
  | "remembered"
  | "forgot"
  | "searchedMemory"
  | "readSkill"
  | "wroteSkill"
  | "deletedSkill"
  | "goals"
  | "setReminder"
  | "cancelledReminder"
  | "checkedReminders"
  | "startedWatching"
  | "openedAddress"
  | "stoppedWatching"
  | "notified"
  | "sentToChannel"
  | "checkedChannels"
  | "pinned"
  | "unpinned"
  | "named"
  | "checkedBudget"
  | "periodChange"
  | "definedSeries"
  | "recordedPoints"
  | "readSeries"
  | "deletedSeries"
  | "computed"
  | "searchedConversation"
  | "used";

export interface ToolDisplay {
  readonly phrase: ToolPhrase;
  readonly icon: ToolIcon;
}

/** A tool the registry does not know (a connected server's) reads as "used <tool> from <server>". */
const DEFAULT_TOOL_DISPLAY: ToolDisplay = { phrase: "used", icon: "tool" };

/** How each tool's call is shown, by tool name. */
const TOOL_DISPLAY: Readonly<Record<string, ToolDisplay>> = {
  get_overview: { phrase: "holdings", icon: "read" },
  get_holdings: { phrase: "holdings", icon: "read" },
  refresh_holdings: { phrase: "holdings", icon: "run" },
  get_history: { phrase: "history", icon: "read" },
  get_period_change: { phrase: "periodChange", icon: "read" },
  define_series: { phrase: "definedSeries", icon: "write" },
  record_points: { phrase: "recordedPoints", icon: "write" },
  read_series: { phrase: "readSeries", icon: "read" },
  delete_series: { phrase: "deletedSeries", icon: "write" },
  compute: { phrase: "computed", icon: "run" },
  get_token_price: { phrase: "prices", icon: "read" },
  http_get: { phrase: "pages", icon: "read" },
  web_search: { phrase: "searchedWeb", icon: "read" },
  list_files: { phrase: "readFiles", icon: "read" },
  read_file: { phrase: "readFiles", icon: "read" },
  search_files: { phrase: "readFiles", icon: "read" },
  write_file: { phrase: "wroteFiles", icon: "write" },
  append_file: { phrase: "wroteFiles", icon: "write" },
  delete_file: { phrase: "deletedFiles", icon: "write" },
  remember: { phrase: "remembered", icon: "write" },
  forget: { phrase: "forgot", icon: "write" },
  search_memories: { phrase: "searchedMemory", icon: "thinking" },
  search_conversation: { phrase: "searchedConversation", icon: "thinking" },
  read_skill: { phrase: "readSkill", icon: "read" },
  write_skill: { phrase: "wroteSkill", icon: "write" },
  delete_skill: { phrase: "deletedSkill", icon: "write" },
  propose_goals: { phrase: "goals", icon: "write" },
  wake_me: { phrase: "setReminder", icon: "run" },
  cancel_wake: { phrase: "cancelledReminder", icon: "run" },
  list_wakes: { phrase: "checkedReminders", icon: "read" },
  watch_source: { phrase: "startedWatching", icon: "run" },
  wait_for_calls: { phrase: "openedAddress", icon: "run" },
  stop_watching: { phrase: "stoppedWatching", icon: "run" },
  notify: { phrase: "notified", icon: "message" },
  send_to_channel: { phrase: "sentToChannel", icon: "message" },
  channels: { phrase: "checkedChannels", icon: "read" },
  pin: { phrase: "pinned", icon: "write" },
  unpin: { phrase: "unpinned", icon: "write" },
  set_name: { phrase: "named", icon: "write" },
  get_my_status: { phrase: "checkedBudget", icon: "read" },
};

export const toolDisplay = (name: string): ToolDisplay =>
  TOOL_DISPLAY[name] ?? DEFAULT_TOOL_DISPLAY;

/** A connected server's tool is named `<server>__<tool>`; any other has server `none`. */
export const toolParts = (name: string): { readonly server: string; readonly tool: string } => {
  const at = name.indexOf("__");
  return at <= 0
    ? { server: "none", tool: name }
    : { server: name.slice(0, at), tool: name.slice(at + 2) };
};

/** Arguments that say what a call looked at, most telling first. */
const SUBJECT_FIELDS = [
  "query",
  "url",
  "path",
  "token",
  "name",
  "series",
  "id",
  "text",
  "note",
  "place",
  "range",
  "from",
] as const;

const SUBJECT_CHARS = 120;

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUBJECT_CHARS ? `${flat.slice(0, SUBJECT_CHARS)}…` : flat;
};

const parsedObject = (json: string | null): Record<string, unknown> | null => {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/**
 * One plain line for a call: what it looked at (its most telling argument), and for a call that
 * failed, why. Null when the call names nothing worth a line.
 */
export const callSubject = (call: Pick<RunCall, "args" | "result" | "ok">): string | null => {
  if (!call.ok && call.result !== null) {
    const failure = parsedObject(call.result);
    const reason = failure?.error ?? failure?.reason ?? traceText(call.result);
    return oneLine(typeof reason === "string" ? reason : call.result);
  }
  const args = parsedObject(call.args);
  if (args === null) return null;
  for (const field of SUBJECT_FIELDS) {
    const value = args[field];
    if (typeof value === "string" && value.trim() !== "") return oneLine(value);
  }
  return null;
};

export interface PhraseCount {
  readonly phrase: ToolPhrase;
  /** The first tool behind it, for the default phrase. */
  readonly tool: string;
  readonly count: number;
}

/** The run's calls as phrases, in the order first used; an unknown tool is a phrase of its own. */
export const phrasesOf = (calls: ReadonlyArray<Pick<RunCall, "name">>): PhraseCount[] => {
  const counts = new Map<string, PhraseCount>();
  for (const call of calls) {
    const { phrase } = toolDisplay(call.name);
    const key = phrase === "used" ? `used:${call.name}` : phrase;
    const seen = counts.get(key);
    counts.set(key, { phrase, tool: call.name, count: (seen?.count ?? 0) + 1 });
  }
  return [...counts.values()];
};

/** How a run ended, as its line says it; null when it ended as expected. */
export const runOutcome = (
  run: Pick<RunItem, "status" | "self" | "said">,
): "stopped" | "unfinished" | "quiet" | null => {
  if (run.status === "stopped") return "stopped";
  if (run.status === "failed") return "unfinished";
  return run.self && run.said === 0 ? "quiet" : null;
};

/** What woke a run the assistant started itself, as a key under `Bot.run.self`. */
export const selfStart = (trigger: string): "wake" | "dream" | "other" =>
  trigger === "wake" ? "wake" : trigger === "dream" ? "dream" : "other";

/** Characters of an argument or result shown before "show more". */
export const TRACE_PREVIEW_CHARS = 280;

/**
 * A call's kept JSON for reading: an object's fields one per line, anything else indented. A trace
 * cut short is no longer JSON and shows as kept.
 */
export const traceText = (json: string | null): string | null => {
  if (json === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return json;
  }
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value, null, 2);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  return entries
    .map(([key, field]) =>
      typeof field === "string" ? `${key}: ${field}` : `${key}: ${JSON.stringify(field, null, 2)}`,
    )
    .join("\n");
};

/** The preview of a long trace, cut at the last line or word break before the limit. */
export const tracePreview = (text: string): { readonly shown: string; readonly cut: boolean } => {
  if (text.length <= TRACE_PREVIEW_CHARS) return { shown: text, cut: false };
  const head = text.slice(0, TRACE_PREVIEW_CHARS);
  const breakAt = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
  return {
    shown: `${breakAt > TRACE_PREVIEW_CHARS / 2 ? head.slice(0, breakAt) : head}…`,
    cut: true,
  };
};
