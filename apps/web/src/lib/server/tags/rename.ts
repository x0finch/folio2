import { Database } from "@folio/db";
import { z } from "zod";
import { NameInput } from "@/lib/server/name-input";
import { serverFn } from "@/lib/server/server-fn";

export const RenameTagInput = z.object({
  tagId: z.string().min(1),
  name: NameInput,
});

export const handleRenameTag = serverFn("renameTag")(function* (
  data: z.infer<typeof RenameTagInput>,
) {
  return yield* (yield* Database).tags.rename(data.tagId, data.name);
});
