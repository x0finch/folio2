import { Effect, Option, Schema } from "effect";
import type { BotContext, Capability, RunContext } from "../capability";
import { type BotTool, type StoreError, ToolError } from "../ports";
import { relativeTime } from "../timeline";
import { MESSAGE, type Section } from "../types";
import { makeLocalTime } from "./local-time";

export const NOTIFY = "notify";
export const SEARCH_CONVERSATION = "search_conversation";

export const DEFAULT_TAIL_CHARS = 4_000;
export const DEFAULT_MAX_RESULTS = 10;
export const DEFAULT_CONVERSATION_TIME_ZONE = "UTC";

export interface ConversationConfig {
  /** How much of the current thread every run starts with. */
  readonly tailChars: number;
  /** How many matches one search returns. */
  readonly maxResults: number;
  /** IANA zone the times shown to the brain are written in. */
  readonly timeZone: string;
}

export const DEFAULT_CONVERSATION_CONFIG: ConversationConfig = {
  tailChars: DEFAULT_TAIL_CHARS,
  maxResults: DEFAULT_MAX_RESULTS,
  timeZone: DEFAULT_CONVERSATION_TIME_ZONE,
};

const SNIPPET_CHARS = 200;

const NotifyArgs = Schema.Struct({
  text: Schema.String,
  to: Schema.optional(Schema.String),
  urgent: Schema.optional(Schema.Boolean),
});
const SearchArgs = Schema.Struct({ query: Schema.String });
const decodeNotify = Schema.decodeUnknownOption(NotifyArgs);
const decodeSearch = Schema.decodeUnknownOption(SearchArgs);

interface Utterance {
  /** `system` is a notice the kernel or a capability wrote, not the brain's own words. */
  readonly who: "owner" | "you" | "system";
  readonly at: number;
  readonly thread: string;
  readonly text: string;
  /** False for an owner letter no run has finished with yet. */
  readonly handled: boolean;
}

const QUEUED = "It will be delivered when this run ends.";
const QUEUED_URGENT = "It will be delivered when this run ends, at any hour.";

/**
 * What was actually said, oldest first. Only the owner's letters are quoted: outside data must
 * never come back into a picture looking like part of the conversation.
 */
const exchange = (
  ctx: BotContext,
  includePrivate: boolean,
  thread?: string,
): Effect.Effect<ReadonlyArray<Utterance>, StoreError> =>
  Effect.gen(function* () {
    // A private exchange is shown only to private runs, which keep nothing of it.
    const visible = (row: { readonly private?: boolean | undefined }) =>
      includePrivate || row.private !== true;
    const letters = (yield* ctx.events({ kind: MESSAGE, thread })).filter(visible).flatMap(
      (event): ReadonlyArray<Utterance> =>
        event.provenance === "owner" && event.status !== "cancelled" && event.text
          ? [
              {
                who: "owner",
                at: event.createdAt,
                thread: event.thread,
                text: event.text,
                handled: event.status === "done",
              },
            ]
          : [],
    );
    const said = (yield* ctx.messages({ thread })).filter(visible).flatMap(
      (message): ReadonlyArray<Utterance> =>
        message.status === "sent" || message.status === "pending"
          ? [
              {
                who: message.system === true ? "system" : "you",
                at: message.createdAt,
                thread: message.thread,
                // Held messages stay visible as unsent, so silence is not read as being ignored.
                text:
                  message.status === "pending"
                    ? `${message.text} (not delivered yet)`
                    : message.text,
                handled: true,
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

const notifyTool = (ctx: RunContext): BotTool => ({
  name: NOTIFY,
  description:
    "Send your owner a message besides your final text: one they must see at once (urgent), or one for another destination. Your final text already reaches your owner in almost every run (each run's instruction says where it goes): do not repeat it here. It is delivered when this run ends; during quiet hours it waits for the morning unless it is urgent.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "The message." },
      to: {
        type: "string",
        description: "Destination; omit to use the usual one.",
      },
      urgent: {
        type: "boolean",
        description:
          "Only for something your owner must act on before morning: it is delivered at once and wakes them.",
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
  execute: (args) =>
    Effect.gen(function* () {
      const input = decodeNotify(args);
      if (Option.isNone(input))
        return yield* new ToolError({
          reason: "expected { text: string, to?: string, urgent?: boolean }",
        });
      const text = input.value.text.trim();
      if (text === "") return yield* new ToolError({ reason: "text cannot be empty" });
      const repeated = ctx.draft
        .changes()
        .some((change) => change._tag === "MessagePut" && change.message.text === text);
      if (repeated)
        return yield* new ToolError({
          reason:
            "this run has already queued a message with exactly this text; it will be delivered once, do not send it again",
        });
      const urgent = input.value.urgent === true;
      const message = ctx.draft.send({ text, to: input.value.to, urgent });
      return {
        id: message.id,
        to: message.to,
        message: `Your owner has not seen this yet. ${urgent ? QUEUED_URGENT : QUEUED}`,
      };
    }),
});

/**
 * The words actually exchanged with the owner, and the one tool for speaking unprompted. The
 * kernel's timeline holds the bot's summaries; this holds the text itself.
 */
export const conversation = (config: Partial<ConversationConfig> = {}): Capability => {
  const { tailChars, maxResults, timeZone } = { ...DEFAULT_CONVERSATION_CONFIG, ...config };
  const local = makeLocalTime(timeZone);

  return {
    name: "conversation",
    recall: (ctx) =>
      Effect.gen(function* () {
        // A letter still waiting gets a run of its own; shown here it would be answered twice.
        // That also leaves out the letters this run is answering: the trigger carries those.
        const said = (yield* exchange(ctx, ctx.trigger.private, ctx.trigger.thread)).filter(
          (utterance) => utterance.handled,
        );
        const lines: Array<string> = [];
        let room = tailChars;
        for (const utterance of said.toReversed()) {
          const line = `[${relativeTime(ctx.now - utterance.at)}] ${utterance.who}: ${utterance.text}`;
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
      // In private mode the reply is the only thing said; a separate message would outlive the exchange.
      ...(ctx.trigger.private ? [] : [notifyTool(ctx)]),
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
            return (yield* exchange(ctx, ctx.trigger.private))
              .toReversed()
              .flatMap((utterance) => {
                const text = utterance.text.toLowerCase();
                return words.every((word) => text.includes(word))
                  ? [
                      {
                        who: utterance.who,
                        when: local.format(utterance.at),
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
