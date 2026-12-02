import { Database } from "@folio/db";
import { Clock, Option } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";
import { type SyncRoundView, syncRoundView } from "./status";

// The selection lives only on the client.
export const GetSyncRoundInput = z.object({ portfolioId: z.string().min(1) });

/** `null` when there was never a round: "never synced" reads differently from "just started". */
export const handleGetSyncRound = serverFn("getSyncRound")(function* (
  data: z.infer<typeof GetSyncRoundInput>,
) {
  const db = yield* Database;
  // Read the key directly, skipping portfolio resolution on this 1.5s poll. The key is user-scoped,
  // so an unknown id just reads empty.
  const round = yield* db.syncRounds.get(data.portfolioId);
  const now = yield* Clock.currentTimeMillis;
  return Option.match(round, {
    onNone: () => null,
    onSome: (r): SyncRoundView | null => syncRoundView(r, now),
  });
});
