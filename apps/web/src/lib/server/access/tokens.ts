import { Database, InvalidInput } from "@folio/db";
import { Clock } from "effect";
import { z } from "zod";
import { sha256Hex } from "@/lib/server/assistant/channels";
import { serverFn } from "@/lib/server/server-fn";

// Tokens the owner hands to an AI app so it can read their portfolio through the MCP endpoint. A
// token is shown once, when made; after that only its hash exists, and its last four characters.

/** Tokens one owner may have. */
const MAX_ACCESS_TOKENS = 5;
const MAX_NAME_CHARS = 40;
const TOKEN_PREFIX = "folio_";
const TOKEN_BYTES = 32;
const SHOWN_CHARS = 4;

export const CreateAccessTokenInput = z.object({
  name: z.string().trim().min(1).max(MAX_NAME_CHARS),
});
export const AccessTokenIdInput = z.object({ id: z.string().min(1) });

const newToken = (): string =>
  TOKEN_PREFIX +
  Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString("base64url");

export const accessTokenHash = sha256Hex;

export const handleGetAccessTokens = serverFn("getAccessTokens")(function* () {
  return yield* (yield* Database).accessTokens.list();
});

/** The only time the token itself leaves the server. */
export const handleCreateAccessToken = serverFn("createAccessToken")(function* (
  data: z.infer<typeof CreateAccessTokenInput>,
) {
  const store = (yield* Database).accessTokens;
  if ((yield* store.list()).length >= MAX_ACCESS_TOKENS)
    return yield* new InvalidInput({
      what: "access token",
      why: `at most ${MAX_ACCESS_TOKENS}; revoke one first`,
    });
  const token = newToken();
  yield* store.create({
    id: crypto.randomUUID(),
    name: data.name,
    tokenHash: yield* accessTokenHash(token),
    last4: token.slice(-SHOWN_CHARS),
    createdAt: yield* Clock.currentTimeMillis,
  });
  return { token };
});

export const handleRevokeAccessToken = serverFn("revokeAccessToken")(function* (
  data: z.infer<typeof AccessTokenIdInput>,
) {
  const revoked = yield* (yield* Database).accessTokens.revoke(data.id);
  if (!revoked) return yield* new InvalidInput({ what: "access token", why: "not found" });
  return { id: data.id };
});
