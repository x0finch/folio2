import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import { userDataVersion } from "../schema";

// Bumped by DB triggers, so no write op has to remember it; `bump` is only for changes to shared
// tables no trigger can tie to a user (a held token's first price). No row = nothing written yet -> 0.
export const makeDataVersionStore = (client: DbClient["Service"], userId: string) => ({
  get: (): Effect.Effect<number> =>
    Effect.map(
      client.query((db) =>
        db
          .select({ version: userDataVersion.version })
          .from(userDataVersion)
          .where(eq(userDataVersion.userId, userId)),
      ),
      (rows) => rows[0]?.version ?? 0,
    ),

  bump: (): Effect.Effect<void> =>
    Effect.asVoid(
      client.query((db) =>
        db
          .insert(userDataVersion)
          .values({ userId, version: 1 })
          .onConflictDoUpdate({
            target: userDataVersion.userId,
            set: { version: sql`${userDataVersion.version} + 1` },
          }),
      ),
    ),
});
