import { Database } from "@folio/db";
import { z } from "zod";
import { NameInput } from "@/lib/server/name-input";
import { serverFn } from "@/lib/server/server-fn";

export const CreateTagInput = z.object({
  portfolioId: z.string().min(1),
  name: NameInput,
});

export const handleCreateTag = serverFn("createTag")(function* (
  data: z.infer<typeof CreateTagInput>,
) {
  return yield* (yield* Database).tags.create({
    portfolioId: data.portfolioId,
    name: data.name,
  });
});
