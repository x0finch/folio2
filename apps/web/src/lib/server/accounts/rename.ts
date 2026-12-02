import { Database } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { NameInput } from "@/lib/server/name-input";
import { serverFn } from "@/lib/server/server-fn";

const log = getLogger(["folio", "web", "accounts"]);

export const RenameAccountInput = z.object({
  accountId: z.string().min(1),
  label: NameInput,
});

export const handleRenameAccount = serverFn("renameAccount")(function* (
  data: z.infer<typeof RenameAccountInput>,
) {
  yield* (yield* Database).accounts.rename(data.accountId, data.label);
  log.info("account renamed", { accountId: data.accountId });
  return { ok: true as const };
});
