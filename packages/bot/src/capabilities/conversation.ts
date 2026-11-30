import { Effect, Option, Schema } from "effect";
import type { BotContext, Capability } from "../capability";
import { type StoreError, ToolError } from "../ports";
import { MESSAGE, type Section } from "../types";

export const NOTIFY = "notify";
export const SEARCH_CONVERSATION = "search_conversation";

export const DEFAULT_TAIL_CHARS = 4_000;
export const DEFAULT_MAX_RESULTS = 10;

export interface ConversationConfig {
  /** How much of the current thread every run starts with. */
  readonly tailChars: number;
  /** How many matches one search returns. */
  readonly maxResults: number;
}

export const DEFAULT_CONVERSATION_CONFIG: ConversationConfig = {
  tailChars: DEFAULT_TAIL_CHARS,
  maxResults: DEFAULT_MAX_RESULTS,
};

const SNIPPET_CHARS = 200;
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
/** Below this many hours a relative time stays in hours, so "yesterday evening" is not "1 d ago". */
const HOURS_SHOWN_AS_HOURS = 48;

const NotifyArgs = Schema.Struct({ text: Schema.String, to: Schema.optional(Schema.String) });
const SearchArgs = Schema.Struct({ query: Schema.String });
const decodeNotify = Schema.decodeUnknownOption(NotifyArgs);
const decodeSearch = Schema.decodeUnknownOption(SearchArgs);

interface Utterance {
  readonly id: string;
  readonly who: "owner" | "you";
  readonly at: number;
  readonly thread: string;
  readonly text: string;
}

const ago = (ms: number): string => {
  const minutes = Math.round(ms / MINUTE_MS);
  if (minutes < 1) return "just now";
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min ago`;
  const hours = Math.round(minutes / MINUTES_PER_HOUR);
  return hours < HOURS_SHOWN_AS_HOURS
    ? `${hours} h ago`
    : `${Math.round(hours / HOURS_PER_DAY)} d ago`;
};

/**
 * What was actually said, oldest first. Only the owner's letters are quoted: outside data must
 * never come back into a picture looking like part of the conversation.
 */
const exchange = (
  ctx: BotContext,
  thread?: string,
): Effect.Effect<ReadonlyArray<Utterance>, StoreError> =>
  Effect.gen(function* () {
    const letters = (yield* ctx.events({ kind: MESSAGE, thread })).flatMap(
      (event): ReadonlyArray<Utterance> =>
        event.provenance === "owner" && event.status !== "cancelled" && event.text
          ? [
              {
                id: event.id,
                who: "owner",
                at: event.createdAt,
                thread: event.thread,
                text: event.text,
              },
            ]
          : [],
    );
    const said = (yield* ctx.messages({ thread })).flatMap(
      (message): ReadonlyArray<Utterance> =>
        message.status === "sent" || message.status === "pending"
          ? [
              {
                id: message.id,
                who: "you",
                at: message.createdAt,
                thread: message.thread,
                text: message.text,
              },
            ]
          : [],
    );
    // Stable: a letter and the reply written in the same instant stay in that order.
    return [...letters, ...said].toSorted((a, b) => a.at - b.at);
  });

const snippet = (text: string, at: number): string => {
  if (text.length <= SNIPPET_CHARS) return text;
  const start = Math.max(0, Math.min(at - SNIPPET_CHARS / 2, text.length - SNIPPET_CHARS));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + SNIPPET_CHARS)}${
    start + SNIPPET_CHARS < text.length ? "…" : ""
  }`;
};

/**
 * The words actually exchanged with the owner, and the one tool for speaking unprompted. The
 * kernel's timeline holds the bot's summaries; this holds the text itself.
 */
export const conversation = (config: Partial<ConversationConfig> = {}): Capability => {
  const { tailChars, maxResults } = { ...DEFAULT_CONVERSATION_CONFIG, ...config };

  return {
    name: "conversation",
    recall: (ctx) =>
      Effect.gen(function* () {
        const answering = new Set(ctx.trigger.events.map((event) => event.id));
        const said = (yield* exchange(ctx, ctx.trigger.thread)).filter(
          (utterance) => !(utterance.who === "owner" && answering.has(utterance.id)),
        );
        const lines: Array<string> = [];
        let room = tailChars;
        for (const utterance of said.toReversed()) {
          const line = `[${ago(ctx.now - utterance.at)}] ${utterance.who}: ${utterance.text}`;
          if (line.length > room) break;
          room -= line.length;
          lines.unshift(line);
        }
        const sections: ReadonlyArray<Section> =
          lines.length === 0
            ? []
            : [{ title: "Your conversation with your owner", body: lines.join("\n") }];
        return sections;
      }),
    tools: (tools, ctx) => [
      ...tools,
      {
        name: NOTIFY,
        description:
          "Send your owner a message they did not ask for. Use it only when something is worth interrupting them.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "The message." },
            to: {
              type: "string",
              description: "Destination; omit to use the usual one.",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.gen(function* () {
            const input = decodeNotify(args);
            if (Option.isNone(input))
              return yield* new ToolError({ reason: "expected { text: string, to?: string }" });
            const text = input.value.text.trim();
            if (text === "") return yield* new ToolError({ reason: "text cannot be empty" });
            const message = ctx.draft.send({ text, to: input.value.to });
            return { status: "queued", id: message.id, to: message.to };
          }),
      },
      {
        name: SEARCH_CONVERSATION,
        description:
          "Search everything you and your owner have said to each other, in every thread, by keywords. Newest first.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words that must all appear." },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: (args) =>
          Effect.gen(function* () {
            const input = decodeSearch(args);
            if (Option.isNone(input))
              return yield* new ToolError({ reason: "expected { query: string }" });
            const words = input.value.query.toLowerCase().split(/\s+/).filter(Boolean);
            const first = words.at(0);
            if (first === undefined) return yield* new ToolError({ reason: "query is empty" });
            return (yield* exchange(ctx))
              .toReversed()
              .flatMap((utterance) => {
                const text = utterance.text.toLowerCase();
                return words.every((word) => text.includes(word))
                  ? [
                      {
                        who: utterance.who,
                        when: new Date(utterance.at).toISOString(),
                        thread: utterance.thread,
                        snippet: snippet(utterance.text, text.indexOf(first)),
                      },
                    ]
                  : [];
              })
              .slice(0, maxResults);
          }),
      },
    ],
  };
};
