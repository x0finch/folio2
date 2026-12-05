/** Where a file attached to a message is kept among the assistant's files. */
export const UPLOADS_DIR = "uploads/";
/** The most one file may hold, the same as any file the assistant keeps. */
export const ATTACHMENT_MAX_BYTES = 1_000_000;
/** What the file picker offers; anything else that turns out to be text is still taken. */
export const ATTACHMENT_ACCEPT = ".csv,.tsv,.txt,.md,.json,.log,text/*";

const NAME_MAX_CHARS = 80;

/**
 * The path a picked file is saved under: its own name with whatever a file path cannot hold
 * turned into `_`, so the assistant sees the name the owner knows it by.
 */
export const uploadPathOf = (name: string): string => {
  const kept = name
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}._-]/gu, "_")
    .replace(/^[^\p{L}\p{N}_]+/u, "")
    .slice(-NAME_MAX_CHARS)
    .replace(/^[^\p{L}\p{N}_]+/u, "");
  return `${UPLOADS_DIR}${kept === "" ? "file" : kept}`;
};

/** The name a saved attachment shows under: its path without the folder. */
export const attachmentName = (path: string): string =>
  path.startsWith(UPLOADS_DIR) ? path.slice(UPLOADS_DIR.length) : path;

export type AttachmentProblem = "too-large" | "not-text";

/** Why a picked file cannot be attached; undefined when it can. */
export const attachmentProblem = (size: number, content: string): AttachmentProblem | undefined => {
  if (size > ATTACHMENT_MAX_BYTES) return "too-large";
  if (content.includes("\u0000")) return "not-text";
  return undefined;
};
