import { FIRST_RUN, FIRST_RUN_ID } from "@folio/bot";
import { Database, InvalidInput } from "@folio/db";
import { Clock, Effect } from "effect";
import { z } from "zod";
import { currentAssistant, wakeCurrentAssistant } from "@/lib/server/runtime";
import { serverFn } from "@/lib/server/server-fn";
import { exportedChannels, unregisterChannels } from "./channels";
import { asHandlerFailure, isWorking, readAssistant, readyAssistant } from "./state";

// The owner's hand on the assistant as a whole: stop what it is doing, name it, forget everything,
// take everything with them. Pausing and resuming live with the conversation.

export const NAME_MAX_CHARS = 40;

/**
 * Ends the run in progress, if any: its letter or wake-up is cancelled, not retried. A pause holds
 * every later run; stop holds nothing after this one.
 */
export const handleStopAssistant = serverFn("stopAssistant")(function* () {
  const bot = yield* readyAssistant;
  const working = yield* isWorking;
  yield* bot.stop;
  return { stopped: working };
}, asHandlerFailure);

export const SetAssistantNameInput = z.object({
  // Empty clears the name.
  name: z
    .string()
    .trim()
    .max(NAME_MAX_CHARS)
    .refine((name) => !/[\r\n]/.test(name), "one line"),
});

export const handleSetAssistantName = serverFn("setAssistantName")(function* (
  data: z.infer<typeof SetAssistantNameInput>,
) {
  const name = data.name === "" ? null : data.name;
  yield* (yield* Database).assistant.updateSettings({ name });
  return { name };
});

// The owner typed the word; the server takes only an explicit yes, so no stray call forgets anything.
export const ResetAssistantInput = z.object({ confirm: z.literal(true) });

/**
 * Forgets everything the assistant keeps: memories, goals, the picture of the owner, skills, tasks,
 * every document, the series it records, its files, the conversation with its log, its channels
 * (Telegram is told to stop calling first) and the MCP servers connected to it. Keys, the default model, the zone, the currency and the name stay; so
 * does a pause. A live assistant then introduces itself again.
 */
export const handleResetAssistant = serverFn("resetAssistant")(function* (
  _data: z.infer<typeof ResetAssistantInput>,
) {
  const { kernel, readiness } = yield* readAssistant;
  const store = (yield* Database).assistant;
  yield* unregisterChannels;
  if (readiness.state !== "ready") {
    yield* store.deleteAll();
    return { reset: true };
  }
  const bot = yield* currentAssistant;
  // Stopped first, then reset under the bot's own lock: a run cut by the stop commits before the
  // rows go, so nothing it wrote comes back after them.
  yield* bot.stop;
  yield* bot.reset;
  yield* store.deleteAll();
  yield* bot.receive({ id: FIRST_RUN_ID, kind: FIRST_RUN, provenance: "self" });
  if (kernel.paused) yield* bot.pause(kernel.reason ?? "");
  else yield* wakeCurrentAssistant;
  return { reset: true };
}, asHandlerFailure);

export const ASSISTANT_EXPORT_FORMAT = "folio-assistant";
const ASSISTANT_EXPORT_VERSION = 1;

/**
 * Everything the assistant keeps for its owner, in one document: its settings (never a key), what
 * it remembers, its documents (goals, profile, skills, tasks' state, pins), the series it records
 * with every point, its files, its channels and MCP servers (never a secret), and the log of letters,
 * runs and messages.
 */
export const assistantExport = Effect.gen(function* () {
  const store = (yield* Database).assistant;
  const exportedAt = yield* Clock.currentTimeMillis;
  const [settings, events, messages, runs, docs, memories, kept, channels, listed, servers] =
    yield* Effect.all([
      store.settings(),
      store.events(),
      store.messages(),
      store.runs(Number.MAX_SAFE_INTEGER),
      store.docs(),
      store.memories(),
      store.series(),
      exportedChannels,
      store.files(),
      store.mcpServers(),
    ]);
  const series = yield* Effect.forEach(kept, ({ name, unit, description, source, createdAt }) =>
    Effect.map(store.points(name), (points) => ({
      name,
      unit,
      description,
      source,
      createdAt,
      points,
    })),
  );
  const files = yield* Effect.forEach(listed, (file) =>
    Effect.map(store.file(file.path), (whole) => ({
      path: file.path,
      content: whole?.content ?? "",
      updatedAt: file.updatedAt,
    })),
  );
  const mcpServers = servers.map(({ name, url, enabled, tools }) => ({
    name,
    url,
    enabled,
    tools: JSON.parse(tools) as unknown,
  }));
  return {
    format: ASSISTANT_EXPORT_FORMAT,
    version: ASSISTANT_EXPORT_VERSION,
    exportedAt,
    settings,
    memories,
    docs,
    series,
    files,
    channels,
    mcpServers,
    events,
    messages,
    runs,
  };
});

/** A name the owner gives in the chat, checked as the settings field checks it. */
export const checkedName = (name: string): Effect.Effect<string, InvalidInput> => {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > NAME_MAX_CHARS || /[\r\n]/.test(trimmed))
    return Effect.fail(
      new InvalidInput({ what: "name", why: `one line of 1 to ${NAME_MAX_CHARS} characters` }),
    );
  return Effect.succeed(trimmed);
};
