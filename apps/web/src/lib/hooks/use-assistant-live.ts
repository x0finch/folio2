import { useEffect, useRef, useState } from "react";
import {
  LIVE_EVENT_TYPES,
  LIVE_EVENTS_PATH,
  type LiveEvent,
  liveBackoffMs,
  parseLiveEvent,
} from "@/lib/core/assistant-live";

/**
 * The page's one event stream from its assistant, open while the page is shown and the document
 * visible. A dropped stream reconnects after a growing wait; `connected` is false meanwhile, so the
 * caller can fall back to polling.
 */
export function useAssistantLive(
  enabled: boolean,
  onEvent: (event: LiveEvent) => void,
): { readonly connected: boolean } {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const close = () => {
      clearTimeout(retry);
      retry = undefined;
      source?.close();
      source = null;
      setConnected(false);
    };

    const open = () => {
      close();
      if (document.visibilityState !== "visible") return;
      const next = new EventSource(LIVE_EVENTS_PATH);
      source = next;
      next.onopen = () => {
        failures = 0;
        setConnected(true);
      };
      for (const type of LIVE_EVENT_TYPES)
        next.addEventListener(type, (message) => {
          const event = parseLiveEvent((message as MessageEvent<string>).data);
          if (event) handler.current(event);
        });
      // The browser's own retry has no backoff and gives up on some failures; this one does both.
      next.onerror = () => {
        close();
        failures += 1;
        retry = setTimeout(open, liveBackoffMs(failures));
      };
    };

    const onVisibility = () => (document.visibilityState === "visible" ? open() : close());
    document.addEventListener("visibilitychange", onVisibility);
    open();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      close();
    };
  }, [enabled]);

  return { connected };
}
