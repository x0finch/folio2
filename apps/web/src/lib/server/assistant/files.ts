import {
  DEFAULT_WORKSPACE_CONFIG,
  MAX_REMOVALS_KEPT,
  memoryProblem,
  OWNER_EDITS_NAMESPACE,
  pathProblem,
  REMOVALS_KEY,
  redactSecrets,
} from "@folio/bot/capabilities";
import { Database, InvalidInput } from "@folio/db";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// The owner's view of the files the assistant keeps, its memory and skills among them: each one
// listed, read, written as plain text and deleted. The next run is told of every change.

const REMOVAL_NOTE = {
  namespace: OWNER_EDITS_NAMESPACE,
  key: REMOVALS_KEY,
  keep: MAX_REMOVALS_KEPT,
};

const filePath = z
  .string()
  .refine((path) => pathProblem(path) === undefined, { message: "not a file path" });

export const FilePathInput = z.object({ path: filePath });

export const SaveFileInput = z.object({
  path: filePath,
  // Characters bound bytes from below, so this refuses nothing the byte limit would keep.
  content: z.string().max(DEFAULT_WORKSPACE_CONFIG.maxFileBytes),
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

/** Written as the owner's, with any secret removed as from a message they send. */
export const handleSaveFile = serverFn("saveFile")(function* (data: z.infer<typeof SaveFileInput>) {
  const { text, removed } = redactSecrets(data.content);
  if (text.includes("\u0000")) return yield* new InvalidInput({ what: "file", why: "not text" });
  const problem = memoryProblem(data.path, text);
  if (problem !== undefined) return yield* new InvalidInput({ what: "memory", why: problem });
  yield* (yield* Database).assistant.putOwnFile(data.path, text);
  return { path: data.path, secretsRemoved: removed };
});

/** Deleted, and noted so the next run does not write it again unasked. */
export const handleDeleteFile = serverFn("deleteFile")(function* (
  data: z.infer<typeof FilePathInput>,
) {
  const removed = yield* (yield* Database).assistant.deleteOwnFile(data.path, REMOVAL_NOTE);
  if (!removed) return yield* new InvalidInput({ what: "file", why: "not found" });
  return { path: data.path };
});
