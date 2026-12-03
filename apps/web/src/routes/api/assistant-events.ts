import { getLogger } from "@logtape/logtape";
import { createFileRoute } from "@tanstack/react-router";
import { Stream } from "effect";
import { liveSignals, liveStream } from "@/lib/server/assistant/live";
import { runForUser } from "@/lib/server/runtime";
import { requireUserId } from "@/lib/server/session/route-auth";

const log = getLogger(["folio", "web", "assistant"]);

// Server-sent events for an open Assistant page. The stream ends when the browser closes it (the
// page went hidden, or was left), which cancels the body and with it the subscription.
export const Route = createFileRoute("/api/assistant-events")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const userId = await requireUserId(request);
        if (userId instanceof Response) return userId;
        const signals = await runForUser(userId, liveSignals);
        // 204 tells EventSource not to reconnect: a dormant assistant has nothing to stream.
        if (signals === null) return new Response(null, { status: 204 });
        log.debug("assistant stream opened", { userId });
        const body = Stream.toReadableStream(liveStream(signals).pipe(Stream.encodeText));
        return new Response(body, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store, no-transform",
            // nginx and similar proxies buffer responses unless told not to.
            "x-accel-buffering": "no",
          },
        });
      },
    },
  },
});
