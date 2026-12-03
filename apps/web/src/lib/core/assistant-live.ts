// What the assistant's event stream says, shared by the route that writes it and the page that
// reads it. Only what happened, never what was said: the page fetches the thread for that.

export type LiveEvent =
  | { readonly type: "run-started"; readonly kind: string }
  | { readonly type: "tool"; readonly name: string }
  | { readonly type: "run-ended" }
  | { readonly type: "message" };

export const LIVE_EVENT_TYPES = ["run-started", "tool", "run-ended", "message"] as const;

export const LIVE_EVENTS_PATH = "/api/assistant-events";

/** First reconnect wait; each failure doubles it up to the cap. */
const LIVE_BACKOFF_MS = 1_000;
const LIVE_BACKOFF_MAX_MS = 60_000;

export const liveBackoffMs = (failures: number): number =>
  Math.min(LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MS * 2 ** Math.max(0, failures - 1));

/** An event's data line, or null for anything the page does not know. */
export const parseLiveEvent = (data: string): LiveEvent | null => {
  try {
    const event = JSON.parse(data) as { type?: unknown; kind?: unknown; name?: unknown };
    if (event.type === "run-started" && typeof event.kind === "string")
      return { type: "run-started", kind: event.kind };
    if (event.type === "tool" && typeof event.name === "string")
      return { type: "tool", name: event.name };
    if (event.type === "run-ended" || event.type === "message") return { type: event.type };
    return null;
  } catch {
    return null;
  }
};
