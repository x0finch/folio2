import { Effect } from "effect";
import type { Capability } from "../capability";
import type { Section } from "../types";

const MEMORY_DIR = "memory/";
/** The one page of memory; kept as a file, but the model and the user only ever see it as a page. */
export const MEMORY_PAGE = "memory/MEMORY.md";
/** The page is in every picture whole, so its size is a cost every run pays. */
export const MEMORY_MAX_CHARS = 4_000;
/** Past this the picture asks for a tidy, before a write would be refused. */
const MEMORY_TIDY_AT_CHARS = 3_000;
export const MEMORY_SECTION_TITLE = "Your memory";
export const PRIVATE_SECTION_TITLE = "Private conversation";

const HOW = [
  `This is your memory page, shown whole below on every run. Edit it with the file tools (path ${MEMORY_PAGE}); it is your only memory, so keep nothing about the user in other files. Keep it short and current: what will matter in a later conversation (the user's views, goals and preferences, how they want you to work), never what Folio's data or your tools give fresh (balances, prices, holdings), what happened in one run, or a secret. When something turns out wrong or the user changes their mind, change the page.`,
  "Write in the user's language, as plain statements with no form of address.",
].join("\n");

/** Why `content` cannot be written to `path`: memory is one bounded page; undefined when it can. */
export const memoryProblem = (path: string, content: string): string | undefined => {
  if (path.startsWith(MEMORY_DIR) && path !== MEMORY_PAGE)
    return `your memory is the one page ${MEMORY_PAGE}; edit that instead`;
  if (path === MEMORY_PAGE && content.length > MEMORY_MAX_CHARS)
    return `your memory page holds at most ${MEMORY_MAX_CHARS} characters, and this is ${content.length}: merge, shorten and drop what no longer holds`;
  return undefined;
};

/** The page as the picture shows it: whole, with a request to tidy once it nears its room. */
export const memoryBody = (content: string | undefined): string => {
  const text = content?.trim() ?? "";
  if (text === "") return "The page is empty: you remember nothing yet.";
  if (text.length <= MEMORY_TIDY_AT_CHARS) return text;
  return [
    text,
    `[The page is ${text.length} of the ${MEMORY_MAX_CHARS} characters it may hold. Tidy it in this run: merge what repeats, shorten, drop what no longer holds.]`,
  ].join("\n");
};

const PRIVATE_BODY =
  "The user is writing in private mode: nothing of this conversation is kept for later. You may read your memory and files but not change them; you cannot set or cancel wake-ups or send any message besides your reply. Later runs never see this exchange, and it is erased from the thread once the user writes outside private mode again. The app already tells them so: do not mention private mode unless they ask. If they ask you to remember or schedule something, tell them to say it again outside private mode.";

/** Memory is one page of plain text the bot edits itself; nothing is typed or scored. */
export const memory = (): Capability => ({
  name: "memory",
  recall: (ctx) =>
    Effect.map(
      ctx.file(MEMORY_PAGE),
      (page): ReadonlyArray<Section> => [
        ...(ctx.trigger.private ? [{ title: PRIVATE_SECTION_TITLE, body: PRIVATE_BODY }] : []),
        { title: MEMORY_SECTION_TITLE, body: `${HOW}\n\n${memoryBody(page?.content)}` },
      ],
    ),
});
