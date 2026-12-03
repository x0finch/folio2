import {
  MAX_REMOVALS_KEPT,
  OWNER_EDITS_NAMESPACE,
  pathProblem,
  REMOVALS_KEY,
} from "@folio/bot/capabilities";
import { Database, InvalidInput } from "@folio/db";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// The owner's view of the files the assistant keeps: each one listed, read and downloaded whole, and
// deleted, which the next run is told of.

const REMOVAL_NOTE = {
  namespace: OWNER_EDITS_NAMESPACE,
  key: REMOVALS_KEY,
  keep: MAX_REMOVALS_KEPT,
};

export const FilePathInput = z.object({
  path: z
    .string()
    .refine((path) => pathProblem(path) === undefined, { message: "not a file path" }),
});

export const handleGetFiles = serverFn("getFiles")(function* () {
  const files = yield* (yield* Database).assistant.files();
  return files.map((file) => ({
    path: file.path,
    size: file.size,
    updatedAt: file.updatedAt,
    writtenBy: file.provenance === "owner" ? ("owner" as const) : ("bot" as const),
  }));
});

export const handleGetFile = serverFn("getFile")(function* (data: z.infer<typeof FilePathInput>) {
  const file = yield* (yield* Database).assistant.file(data.path);
  if (file === undefined) return yield* new InvalidInput({ what: "file", why: "not found" });
  return { path: file.path, content: file.content, size: file.size, updatedAt: file.updatedAt };
});

/** Deleted, and noted so the next run does not write it again unasked. */
export const handleDeleteFile = serverFn("deleteFile")(function* (
  data: z.infer<typeof FilePathInput>,
) {
  const removed = yield* (yield* Database).assistant.deleteOwnFile(data.path, REMOVAL_NOTE);
  if (!removed) return yield* new InvalidInput({ what: "file", why: "not found" });
  return { path: data.path };
});
