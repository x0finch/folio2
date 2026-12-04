import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import { accessTokens } from "../schema";

// Tokens other apps present to read a user's portfolio. The app makes the token and hashes it; only
// the hash is stored, so a token is shown once and can never be read back.

export interface AccessTokenInfo {
  readonly id: string;
  readonly name: string;
  readonly last4: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

export interface AccessTokenInput {
  readonly id: string;
  readonly name: string;
  readonly tokenHash: string;
  readonly last4: string;
  readonly createdAt: number;
}

export const makeAccessTokenStore = (client: DbClient["Service"], userId: string) => ({
  list: (): Effect.Effect<AccessTokenInfo[]> =>
    client.query((db) =>
      db
        .select({
          id: accessTokens.id,
          name: accessTokens.name,
          last4: accessTokens.last4,
          createdAt: accessTokens.createdAt,
          lastUsedAt: accessTokens.lastUsedAt,
        })
        .from(accessTokens)
        .where(eq(accessTokens.userId, userId))
        .orderBy(asc(accessTokens.createdAt), asc(accessTokens.id)),
    ),

  create: (input: AccessTokenInput): Effect.Effect<void> =>
    Effect.asVoid(client.query((db) => db.insert(accessTokens).values({ ...input, userId }))),

  /** Whether there was one to revoke. */
  revoke: (id: string): Effect.Effect<boolean> =>
    Effect.map(
      client.query((db) =>
        db
          .delete(accessTokens)
          .where(and(eq(accessTokens.userId, userId), eq(accessTokens.id, id)))
          .returning({ id: accessTokens.id }),
      ),
      (rows) => rows.length > 0,
    ),
});

export const makeGlobalAccessTokenStore = (client: DbClient["Service"]) => ({
  /**
   * Whose token this is, stamping the use. Unscoped because the caller is not signed in: the token
   * is the proof, and only its hash is kept.
   */
  use: (tokenHash: string, usedAt: number): Effect.Effect<string | undefined> =>
    Effect.map(
      client.query((db) =>
        db
          .update(accessTokens)
          .set({ lastUsedAt: usedAt })
          .where(eq(accessTokens.tokenHash, tokenHash))
          .returning({ userId: accessTokens.userId }),
      ),
      (rows) => rows[0]?.userId,
    ),
});
