import { redactSecrets, WATCH_CALL, type WatchInbox } from "@folio/bot/capabilities";
import { Database } from "@folio/db";
import { Clock, Effect } from "effect";
import { config } from "@/lib/server/platform/config";
import { forUser, wakeCurrentAssistant } from "@/lib/server/runtime";
import { randomHex, sha256Hex } from "./channels";
import { asHandlerFailure, readAssistant, readyAssistant } from "./state";

// The address an outside service calls to wake the assistant. The token in its path is the only
// proof a call carries, so it is long, shown once, and kept only as its SHA-256.

const INBOX_PATH = "/api/assistant-inbox";
const TOKEN_BYTES = 24;
/** What a call may carry into a run; the rest is cut. */
const INBOX_MAX_CHARS = 4_000;

const NO_PUBLIC_ADDRESS =
  "this Folio has no public address set, so nothing outside can call it; watch a source that can be read instead";

export const folioWatchInbox: WatchInbox = {
  open: (id, ctx) =>
    Effect.gen(function* () {
      const base = config("PUBLIC_URL");
      if (base === undefined) return { failed: NO_PUBLIC_ADDRESS };
      const token = randomHex(TOKEN_BYTES);
      const hash = yield* sha256Hex(token);
      const now = yield* Clock.currentTimeMillis;
      yield* forUser(
        ctx.owner,
        Effect.flatMap(Database, (db) => db.assistant.putInbox(id, hash, now)),
      );
      return { url: new URL(`${INBOX_PATH}/${token}`, base).href };
    }).pipe(
      Effect.catch(() => Effect.succeed({ failed: "the address could not be saved; try again" })),
    ),
  close: (id, ctx) =>
    forUser(
      ctx.owner,
      Effect.flatMap(Database, (db) => db.assistant.removeInbox(id)),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("assistant inbox not closed").pipe(
          Effect.annotateLogs({ error: String(error) }),
        ),
      ),
    ),
};

/** What was sent to a watch's address, handed to its owner's assistant as outside data. */
export const handleInboxCall = (watchId: string, callId: string, body: string) =>
  Effect.gen(function* () {
    const { readiness } = yield* readAssistant;
    if (readiness.state !== "ready") return "ignored" as const;
    const bot = yield* readyAssistant;
    yield* bot.receive({
      id: `call:${callId}`,
      kind: WATCH_CALL,
      provenance: "outside",
      payload: { watch: watchId, text: redactSecrets(body.slice(0, INBOX_MAX_CHARS)).text },
    });
    yield* wakeCurrentAssistant;
    return "received" as const;
  }).pipe(asHandlerFailure);
