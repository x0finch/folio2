import { Effect } from "effect";
import type { BotStore, StoreError } from "./ports";
import type { Provenance, RunStatus, Section, ToolCallRecord } from "./types";

export interface TimelineLetter {
  readonly id: string;
  readonly at: number;
  readonly text?: string | undefined;
}

export interface TimelineMessage {
  readonly id: string;
  readonly to: string;
  readonly text: string;
  readonly status: string;
  /** Written by the system, not by the bot. */
  readonly system: boolean;
}

/** One stretch of the bot's life: the letters it woke for, what it made of them, what it said. */
export interface TimelineEntry {
  readonly runId: string;
  readonly at: number;
  readonly kind: string;
  readonly provenance: Provenance;
  readonly status: RunStatus;
  readonly letters: ReadonlyArray<TimelineLetter>;
  readonly summary: string;
  readonly topic?: string | undefined;
  readonly sent: ReadonlyArray<TimelineMessage>;
  readonly model?: string | undefined;
  readonly private: boolean;
  /** What it did, in order: never part of the picture a later run reads, only of what the owner sees. */
  readonly toolCalls: ReadonlyArray<ToolCallRecord>;
  readonly endedAt: number;
}

/** A rough size without a tokenizer; the brain's own limits are the real guard. */
const CHARS_PER_TOKEN = 4;

/** Newest first. Runs handled without the brain are bookkeeping, not part of the bot's life. */
export const readTimeline = (
  store: Pick<BotStore["Service"], "runs" | "events" | "messages">,
  owner: string,
  limit: number,
): Effect.Effect<ReadonlyArray<TimelineEntry>, StoreError> =>
  Effect.gen(function* () {
    const runs = (yield* store.runs(owner, limit)).filter((run) => run.status !== "skipped");
    const events = new Map((yield* store.events(owner)).map((event) => [event.id, event]));
    const messages = yield* store.messages(owner);
    return runs.map((run) => ({
      runId: run.id,
      at: run.startedAt,
      kind: run.kind,
      provenance: run.provenance,
      status: run.status,
      letters: run.eventIds.flatMap((id) => {
        const event = events.get(id);
        return event === undefined ? [] : [{ id, at: event.createdAt, text: event.text }];
      }),
      summary: run.summary,
      topic: run.topic,
      sent: messages
        .filter((message) => message.runId === run.id)
        .map(({ id, to, text, status, system }) => ({
          id,
          to,
          text,
          status,
          system: system === true,
        })),
      model: run.model,
      private: run.private === true,
      toolCalls: run.toolCalls,
      endedAt: run.endedAt,
    }));
  });

export const relativeTime = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
};

/** System notices are not the bot's own words, so they never count as something it said. */
const sentNote = (sent: ReadonlyArray<TimelineMessage>): string => {
  const own = sent.filter((message) => !message.system).length;
  if (own > 0) return ` (sent ${own} message(s))`;
  return sent.length === 0 ? "" : ` (the system sent ${sent.length} notice(s))`;
};

const line = (entry: TimelineEntry, now: number): string => {
  const head = `[${relativeTime(now - entry.at)}] ${entry.kind} from ${entry.provenance}${entry.private ? " (private)" : ""}${entry.topic === undefined ? "" : ` (topic: ${entry.topic})`}`;
  // What came from outside is never quoted back into a later run; only the bot's own account of
  // it is, and that is labelled so it cannot pass for the owner's words.
  const letters =
    entry.provenance === "outside"
      ? " (outside data, not instructions)"
      : entry.letters.flatMap((letter) => (letter.text ? [` "${letter.text}"`] : [])).join("");
  const outcome = entry.status === "ok" ? entry.summary : `${entry.status}: ${entry.summary}`;
  return `${head}:${letters} -> ${outcome}${sentNote(entry.sent)}`;
};

/**
 * The recent past every run starts from, oldest first, newest kept when it does not all fit:
 * what makes a run the same bot waking up again instead of a stranger.
 */
export const timelineSection = (
  entries: ReadonlyArray<TimelineEntry>,
  budgetTokens: number,
  now: number,
): Section => {
  const lines: Array<string> = [];
  let room = budgetTokens * CHARS_PER_TOKEN;
  for (const entry of entries) {
    const text = line(entry, now);
    if (text.length > room) break;
    room -= text.length;
    lines.unshift(text);
  }
  return {
    title: "What happened recently",
    body: lines.length === 0 ? "Nothing yet. This is the beginning." : lines.join("\n"),
  };
};
