import type { EventQuery, MessageQuery } from "./ports";
import type { BotEvent, BotMessage } from "./types";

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

/** The owner is never kept waiting behind the bot's own work; then oldest due first. */
export const byPriority = (a: BotEvent, b: BotEvent): number => {
  const rank = (event: BotEvent) => (event.provenance === "owner" ? 0 : 1);
  return rank(a) - rank(b) || a.dueAt - b.dueAt || a.createdAt - b.createdAt;
};
