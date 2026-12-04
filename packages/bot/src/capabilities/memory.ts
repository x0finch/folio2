import { Effect } from "effect";
import type { Capability } from "../capability";
import type { Section } from "../types";

export const MEMORY_DIR = "memory/";
export const MEMORY_INDEX = "memory/MEMORY.md";
/** The index is in every picture, so its size is a cost every run pays. */
export const MEMORY_INDEX_MAX_CHARS = 4_000;
export const MEMORY_SECTION_TITLE = "Your memory";
export const PRIVATE_SECTION_TITLE = "Private conversation";

const HOW = [
  `Your memory is the folder ${MEMORY_DIR} in your files, which you read and write with the file tools. ${MEMORY_INDEX} is its index and is shown below on every run; every other file there is read only when you open it, so open one whenever its line looks relevant to what you are doing.`,
  "Keep what will matter in a later conversation: the user's views, goals and preferences, how they want you to work, and facts about them that will matter later. Do not keep what Folio's data or your tools give fresh (balances, prices, holdings), what happened in one run, or a secret.",
  `Keep each subject in its own file ("${MEMORY_DIR}<topic>.md") and add one line to the index: "- [title](<topic>.md): what it holds". Before writing, look in the index for a file on the same subject and update it rather than keep a second one; when something turns out wrong or the user changes their mind, edit or delete the file and its line. The index is a short list of pointers, never the memories themselves.`,
  "Write in the language the user writes to you in, as plain statements with no subject and no form of address.",
].join("\n");

const PRIVATE_BODY =
  "The user is writing in private mode: nothing of this conversation is kept for later. You may read your memory and files but not change them; you cannot set or cancel wake-ups or send any message besides your reply. Later runs never see this exchange, and it is erased from the thread once the user writes outside private mode again. The app already tells them so: do not mention private mode unless they ask. If they ask you to remember or schedule something, tell them to say it again outside private mode.";

/** The index as the picture shows it, cut to the room it has and saying so. */
export const indexBody = (content: string | undefined): string => {
  const text = content?.trim() ?? "";
  if (text === "") return `${MEMORY_INDEX} is empty: you remember nothing yet.`;
  if (text.length <= MEMORY_INDEX_MAX_CHARS) return text;
  return [
    text.slice(0, MEMORY_INDEX_MAX_CHARS),
    `[${MEMORY_INDEX} is ${text.length} characters, over the ${MEMORY_INDEX_MAX_CHARS} shown here; the rest is cut off. Tidy it in this run: one short line per file, merge files on the same subject, delete what no longer holds.]`,
  ].join("\n");
};

/**
 * Memory is plain files the bot reads and writes itself: the index is in every picture, the rest
 * a read away. Nothing is typed or scored, so it works in whatever language the user writes.
 */
export const memory = (): Capability => ({
  name: "memory",
  recall: (ctx) =>
    Effect.map(
      ctx.file(MEMORY_INDEX),
      (index): ReadonlyArray<Section> => [
        ...(ctx.trigger.private ? [{ title: PRIVATE_SECTION_TITLE, body: PRIVATE_BODY }] : []),
        { title: MEMORY_SECTION_TITLE, body: `${HOW}\n\n${indexBody(index?.content)}` },
      ],
    ),
});
