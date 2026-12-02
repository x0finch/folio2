import { Database } from "@folio/db";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

export const RemoveActivityInput = z.object({
  accountId: z.string().min(1),
  activityId: z.string().min(1),
});

// No oversell check: deleting only removes activity, and the derived amount clamps at 0.
export const handleRemoveManualActivity = serverFn("removeManualActivity")(function* (
  data: z.infer<typeof RemoveActivityInput>,
) {
  yield* (yield* Database).manual.removeActivity(data.accountId, data.activityId);
  return { ok: true as const };
});
