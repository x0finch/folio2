import { Database } from "@folio/db";
import { z } from "zod";
import { NameInput } from "@/lib/server/name-input";
import { serverFn } from "@/lib/server/server-fn";

export const CreatePortfolioInput = z.object({ name: NameInput });

export const handleCreatePortfolio = serverFn("createPortfolio")(function* (
  data: z.infer<typeof CreatePortfolioInput>,
) {
  const pf = yield* (yield* Database).portfolios.create({ name: data.name });
  return { id: pf.id };
});
