import type { Limits } from "./types";

export const MAIN_THREAD = "main";

/** Where a reply goes when the event names no source. */
export const CONVERSATION = "conversation";

export const KERNEL_NAMESPACE = "kernel";
export const STATE_KEY = "state";

export const FIRST_RUN_ID = "first-run";

export const TEXT_GOES_NOWHERE =
  "Nothing you write in this run reaches the user: finish with empty text.";
export const TEXT_GOES_TO_OWNER =
  "Your final text is sent to the user as a message they did not ask for: it waits out their quiet hours and counts toward the day's limit. Leave it empty to say nothing.";

export interface Policy {
  /** Runs an event gets before it is buried, counting ones cut by a restart. */
  readonly maxAttempts: number;
  /** Doubles with each failed attempt. */
  readonly retryBaseMs: number;
  /** Pending events one bot may hold; more are refused so a flood cannot bury the owner. */
  readonly inboxCap: number;
  readonly maxSendAttempts: number;
  readonly sendRetryBaseMs: number;
  readonly replyTo: string;
  /** How much of the recent timeline every run starts with. */
  readonly timelineTokens: number;
  /**
   * Which tools a run started by outside data is offered: `open` gives every tool that did not
   * set `outside: false`, `closed` only those that set `outside: true`. Closed, an event such a
   * run inserts is `outside` too, so the restriction follows the chain of wake-ups.
   */
  readonly outsideTools: "open" | "closed";
}

export const DEFAULT_POLICY: Policy = {
  maxAttempts: 3,
  retryBaseMs: 30_000,
  inboxCap: 100,
  maxSendAttempts: 3,
  sendRetryBaseMs: 30_000,
  replyTo: CONVERSATION,
  timelineTokens: 1_500,
  outsideTools: "open",
};

/** How far back the timeline is read before it is cut to its token budget. */
export const TIMELINE_SCAN_RUNS = 60;

export const DEFAULT_LIMITS: Limits = {
  maxModelCalls: 12,
  maxToolCalls: 24,
  maxMillis: 120_000,
  maxTokens: 200_000,
};

export const LATE_NOTICE_MS = 60_000;

/** How much of a tool call's arguments and result the run record keeps for the owner to read. */
export const TOOL_TRACE_MAX_CHARS = 4_000;
export const TRACE_CUT = "…";

/** JSON of `value`, cut to `TOOL_TRACE_MAX_CHARS` with `TRACE_CUT` at the end when longer. */
export const traceOf = (value: unknown): string => {
  let text: string;
  try {
    text = JSON.stringify(value ?? null) ?? "null";
  } catch {
    text = String(value);
  }
  return text.length <= TOOL_TRACE_MAX_CHARS
    ? text
    : `${text.slice(0, TOOL_TRACE_MAX_CHARS)}${TRACE_CUT}`;
};

/** A topic is a heading, not a sentence. */
export const TOPIC_MAX_CHARS = 60;
export const cutTopic = (topic: string): string => topic.trim().slice(0, TOPIC_MAX_CHARS);

export const backoffMs = (baseMs: number, attempt: number): number =>
  baseMs * 2 ** (Math.max(attempt, 1) - 1);
