import { type Capability, ToolError } from "@folio/bot";
import { Database } from "@folio/db";
import { Effect, Schema } from "effect";
import { forUser } from "@/lib/server/runtime";
import { checkedName, NAME_MAX_CHARS } from "./control";

// The assistant's name: chosen by its owner (in Settings, or in the chat, which it then saves), and
// part of who it is in every run.

export const SET_NAME = "set_name";
export const NAME_SECTION_TITLE = "Your name";

const NameArgs = Schema.Struct({ name: Schema.String });

const named = (name: string) =>
  `Your owner calls you ${name}. That is your name: use it when you speak of yourself, and answer to it.`;

const UNNAMED = `You have no name yet. In your first conversation, or the next time it fits naturally, propose one short name and ask whether your owner would like that or another; do not insist. When they give or accept a name, save it with ${SET_NAME} the same turn.`;

/** The owner's settings row, read as the owner; a failure reads as no name rather than failing the run. */
const nameOf = (owner: string) =>
  forUser(
    owner,
    Effect.map(
      Effect.flatMap(Database, (db) => db.assistant.settings()),
      (settings) => settings.name,
    ),
  ).pipe(Effect.catch(() => Effect.succeed(null)));

export const identity = (): Capability => ({
  name: "identity",
  recall: (ctx) =>
    Effect.map(nameOf(ctx.owner), (name) => [
      { title: NAME_SECTION_TITLE, body: name === null ? UNNAMED : named(name) },
    ]),
  // What these write stays on the owner's screen, and a private run leaves nothing behind.
  tools: (tools, ctx) =>
    ctx.trigger.private
      ? tools
      : [
          ...tools,
          {
            name: SET_NAME,
            description: `Saves the name your owner chose for you; it shows in their app beside your messages. Use it only when your owner gives you a name or accepts one you proposed, never to rename yourself on your own. One line, at most ${NAME_MAX_CHARS} characters. Returns the saved name.`,
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "The name, as your owner wrote it." },
              },
              required: ["name"],
              additionalProperties: false,
            },
            // Only the owner names it: a run woken by outside data must not rename it.
            outside: false,
            execute: (args) =>
              Effect.gen(function* () {
                const { name } = yield* Schema.decodeUnknownEffect(NameArgs)(args ?? {}).pipe(
                  Effect.mapError(
                    () => new ToolError({ reason: "invalid arguments: name is required" }),
                  ),
                );
                const checked = yield* checkedName(name).pipe(
                  Effect.mapError(
                    (error) => new ToolError({ reason: `invalid name: ${error.why}` }),
                  ),
                );
                yield* forUser(
                  ctx.owner,
                  Effect.flatMap(Database, (db) => db.assistant.updateSettings({ name: checked })),
                ).pipe(
                  Effect.mapError(
                    () => new ToolError({ reason: "the name could not be saved right now" }),
                  ),
                );
                return { name: checked };
              }),
          },
        ],
});
