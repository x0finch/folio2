import { Database } from "@folio/db";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// accountId is required since a token can be held by several manual accounts.
export const RemoveManualTokenInput = z.object({
  accountId: z.string().min(1),
  tokenId: z.string().min(1),
});

// Removes only this account's activities for the token: the `tokens` row is shared reference data.
export const handleRemoveManualToken = serverFn("removeManualToken")(function* (
  data: z.infer<typeof RemoveManualTokenInput>,
) {
  yield* (yield* Database).manual.detachHolding(data.accountId, data.tokenId);
  return { ok: true as const };
});
