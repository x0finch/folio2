import { GlobalDatabase } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { sha256Hex } from "@/lib/server/assistant/channels";
import { handleInboxCall } from "@/lib/server/assistant/watch-inbox";
import { createThrottle } from "@/lib/server/platform/throttle";
import { runBackground, runForUser, withGlobalDb } from "@/lib/server/runtime";

const log = getLogger(["folio", "web", "assistant"]);

/** A notification is a few kilobytes; anything far larger is not one. */
const MAX_BODY_CHARS = 64_000;
const CALLS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;
const calls = createThrottle({ limit: CALLS_PER_MINUTE, windowMs: MINUTE_MS, maxKeys: 10_000 });

// Where an outside service calls to wake an assistant. Nobody signs in here: the token in the path
// is the proof, looked up by its hash. An unknown token is told nothing a known one is not.
export const Route = createFileRoute("/api/assistant-inbox/$token")({
  server: {
    handlers: {
      POST: async ({ params, request }: { params: { token: string }; request: Request }) => {
        const hash = await Effect.runPromise(sha256Hex(params.token));
        if (!calls.allow(hash)) return new Response("Too many calls", { status: 429 });
        const found = await runBackground(
          withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.assistant.inboxByTokenHash(hash))),
        );
        if (found === undefined) return new Response("Not found", { status: 404 });
        const body = await request.text();
        if (body.length > MAX_BODY_CHARS) return new Response("Too large", { status: 413 });
        const taken = await runForUser(
          found.userId,
          handleInboxCall(found.watchId, crypto.randomUUID(), body),
        );
        log.info("assistant inbox call", { userId: found.userId, watchId: found.watchId, taken });
        return new Response(null, { status: 202 });
      },
    },
  },
});
