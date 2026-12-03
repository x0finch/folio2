import type { EventQuery, MemoryQuery, MessageQuery } from "./ports";
import type { BotEvent, BotMemory, BotMessage } from "./types";

export const matchesEvent = (event: BotEvent, query: EventQuery | undefined): boolean =>
  query === undefined ||
  ((query.status === undefined || event.status === query.status) &&
    (query.kind === undefined || event.kind === query.kind) &&
    (query.thread === undefined || event.thread === query.thread) &&
    (query.dueBefore === undefined || event.dueAt <= query.dueBefore));

export const matchesMessage = (message: BotMessage, query: MessageQuery | undefined): boolean =>
  query === undefined ||
  ((query.status === undefined || message.status === query.status) &&
    (query.thread === undefined || message.thread === query.thread) &&
    (query.dueBefore === undefined || message.dueAt <= query.dueBefore));

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/u;
const WORD = /[\p{L}\p{N}]+/gu;
const MIN_WORD_CHARS = 3;

/** Words for a match: CJK runs as overlapping pairs of characters, since they are written without spaces. */
const searchWords = (text: string): ReadonlySet<string> => {
  const words = new Set<string>();
  for (const [run] of text.toLowerCase().matchAll(WORD)) {
    if (!CJK.test(run)) {
      if (run.length >= MIN_WORD_CHARS) words.add(run);
      continue;
    }
    const chars = [...run];
    if (chars.length === 1) words.add(run);
    for (let at = 0; at + 1 < chars.length; at++) words.add(`${chars[at]}${chars[at + 1]}`);
  }
  return words;
};

/** How many of the query's words a text holds; 0 is no match. */
const matchScore = (text: string, about: string): number => {
  const held = searchWords(text);
  let score = 0;
  for (const word of searchWords(about)) {
    if (held.has(word) || [...held].some((candidate) => candidate.startsWith(word))) score++;
  }
  return score;
};

export const matchesMemory = (memory: BotMemory, query: MemoryQuery | undefined): boolean =>
  query === undefined ||
  ((query.now === undefined || memory.expiresAt === undefined || memory.expiresAt > query.now) &&
    (query.source === undefined || memory.source === query.source) &&
    (query.durability === undefined ||
      (query.durability === "permanent") === (memory.expiresAt === undefined)) &&
    (query.minImportance === undefined || memory.importance >= query.minImportance) &&
    (query.about === undefined || matchScore(memory.text, query.about) > 0));

/** Most important first, then most recently written. */
export const byImportance = (a: BotMemory, b: BotMemory): number =>
  b.importance - a.importance || b.updatedAt - a.updatedAt;

/** The reference ranking: words matched, then importance and recency. Stores may rank better. */
export const rankMemories = (
  memories: Iterable<BotMemory>,
  query: MemoryQuery | undefined,
): ReadonlyArray<BotMemory> => {
  const matching = [...memories].filter((memory) => matchesMemory(memory, query));
  const about = query?.about;
  const ranked =
    about === undefined
      ? matching.toSorted(byImportance)
      : matching.toSorted(
          (a, b) => matchScore(b.text, about) - matchScore(a.text, about) || byImportance(a, b),
        );
  return query?.limit === undefined ? ranked : ranked.slice(0, query.limit);
};

/** The owner is never kept waiting behind the bot's own work; then oldest due first. */
export const byPriority = (a: BotEvent, b: BotEvent): number => {
  const rank = (event: BotEvent) => (event.provenance === "owner" ? 0 : 1);
  return rank(a) - rank(b) || a.dueAt - b.dueAt || a.createdAt - b.createdAt;
};
