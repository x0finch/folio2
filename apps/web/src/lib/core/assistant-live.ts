// What the assistant's event stream says, shared by the route that writes it and the page that
// reads it: what happened, and the answer to the owner's own message as it is written. The thread
// itself is still fetched; the stream only shows it sooner.

export type LiveEvent =
  | { readonly type: "run-started"; readonly kind: string }
  | { readonly type: "tool"; readonly name: string }
  | { readonly type: "text"; readonly delta: string }
  /** What was written so far is withdrawn: the answer starts again. */
  | { readonly type: "text-reset" }
  | { readonly type: "run-ended" }
  | { readonly type: "message" };

export const LIVE_EVENT_TYPES = [
  "run-started",
  "tool",
  "text",
  "text-reset",
  "run-ended",
  "message",
] as const;

export const LIVE_EVENTS_PATH = "/api/assistant-events";

/** First reconnect wait; each failure doubles it up to the cap. */
const LIVE_BACKOFF_MS = 1_000;
const LIVE_BACKOFF_MAX_MS = 60_000;

export const liveBackoffMs = (failures: number): number =>
  Math.min(LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MS * 2 ** Math.max(0, failures - 1));

/** An event's data line, or null for anything the page does not know. */
export const parseLiveEvent = (data: string): LiveEvent | null => {
  try {
    const event = JSON.parse(data) as {
      type?: unknown;
      kind?: unknown;
      name?: unknown;
      delta?: unknown;
    };
    if (event.type === "run-started" && typeof event.kind === "string")
      return { type: "run-started", kind: event.kind };
    if (event.type === "tool" && typeof event.name === "string")
      return { type: "tool", name: event.name };
    if (event.type === "text" && typeof event.delta === "string")
      return { type: "text", delta: event.delta };
    if (event.type === "run-ended" || event.type === "message" || event.type === "text-reset")
      return { type: event.type };
    return null;
  } catch {
    return null;
  }
};
