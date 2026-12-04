import { GlobalDatabase } from "@folio/db";
import { Effect } from "effect";
import { createThrottle } from "@/lib/server/platform/throttle";
import { runBackground, withGlobalDb } from "@/lib/server/runtime";
import { answerMcp } from "./mcp-server";
import { accessTokenHash } from "./tokens";

/** A request is a tool call with a few arguments; anything far larger is not one. */
const MAX_BODY_CHARS = 64_000;
const CALLS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const calls = createThrottle({ limit: CALLS_PER_MINUTE, windowMs: MINUTE_MS, maxKeys: 10_000 });

const BEARER = /^Bearer\s+(\S+)$/i;

const plain = (status: number, text: string, headers?: Record<string, string>) =>
  new Response(text, { status, headers });

/**
 * One MCP request over HTTP. Nobody signs in here: the bearer token is the proof, looked up by its
 * hash, and the answer is that token's owner's data and no one else's.
 */
export const handleMcpPost = async (request: Request): Promise<Response> => {
  const token = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
  const refused = () => plain(401, "Unauthorized", { "www-authenticate": "Bearer" });
  if (token === undefined) return refused();
  const hash = await Effect.runPromise(accessTokenHash(token));
  if (!calls.allow(hash)) return plain(429, "Too many calls");
  const userId = await runBackground(
    withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.accessTokens.use(hash, Date.now()))),
  );
  if (userId === undefined) return refused();
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return plain(413, "Too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return plain(400, "Not JSON");
  }
  const answer = await runBackground(answerMcp(userId, body));
  return answer === undefined ? new Response(null, { status: 202 }) : Response.json(answer);
};
