import { GlobalDatabase } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import {
  handleTelegramUpdate,
  sha256Hex,
  TELEGRAM_SECRET_HEADER,
} from "@/lib/server/assistant/channels";
import { runBackground, runForUser, withGlobalDb } from "@/lib/server/runtime";

const log = getLogger(["folio", "web", "assistant"]);

/** Telegram's updates are a few kilobytes; anything far larger is not one. */
const MAX_BODY_CHARS = 1_000_000;

// Where Telegram delivers what the owner writes to their bot. Nobody signs in here: the path names
// the channel, and the secret header Telegram was given when the webhook was set proves the call.
// Every update that passes is answered 200, or Telegram would send it again and again.
export const Route = createFileRoute("/api/assistant-telegram/$hook")({
  server: {
    handlers: {
      POST: async ({ params, request }: { params: { hook: string }; request: Request }) => {
        const found = await runBackground(
          withGlobalDb(
            Effect.flatMap(GlobalDatabase, (db) => db.assistant.channelByHook(params.hook)),
          ),
        );
        if (found === undefined) return new Response("Not found", { status: 404 });
        const offered = await Effect.runPromise(
          sha256Hex(request.headers.get(TELEGRAM_SECRET_HEADER) ?? ""),
        );
        if (offered !== found.hookSecretHash) return new Response("Unauthorized", { status: 401 });
        const raw = await request.text();
        if (raw.length > MAX_BODY_CHARS) return new Response("Too large", { status: 413 });
        let update: unknown;
        try {
          update = JSON.parse(raw);
        } catch {
          return new Response("Bad request", { status: 400 });
        }
        const taken = await runForUser(found.userId, handleTelegramUpdate(update));
        log.info("assistant telegram update", { userId: found.userId, taken });
        return new Response(null, { status: 200 });
      },
    },
  },
});
