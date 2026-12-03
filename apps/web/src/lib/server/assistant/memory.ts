import { MAX_IMPORTANCE, MIN_IMPORTANCE, WAKE } from "@folio/bot";
import {
  DEFAULT_GOALS_MAX_CHARS,
  DEFAULT_MEMORY_CONFIG,
  ENDED_WITH_MEMORY,
  GOALS_KEY,
  GOALS_NAMESPACE,
  MAX_REMOVALS_KEPT,
  memoryOf,
  OWNER_EDITS_NAMESPACE,
  PROFILE_KEY,
  PROFILE_NAMESPACE,
  REMOVALS_KEY,
  secretProblem,
  wakeId,
} from "@folio/bot/capabilities";
import { Database, InvalidInput } from "@folio/db";
import { Clock, Effect } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// The owner's view of what the assistant keeps about them: its memories, the goals and its picture
// of them. Every edit is written as the owner's own, straight to the store, so the next run reads it.

const SEARCH_MAX_CHARS = 200;
const SOURCES = ["owner", "bot", "manual"] as const;
const DURABILITIES = ["permanent", "temporary"] as const;

/** What the owner removes is noted for the assistant's next run, which could not see it go. */
const REMOVAL_NOTE = {
  namespace: OWNER_EDITS_NAMESPACE,
  key: REMOVALS_KEY,
  keep: MAX_REMOVALS_KEPT,
};

const MemoryText = z.string().trim().min(1).max(DEFAULT_MEMORY_CONFIG.maxChars);
const Importance = z.number().int().min(MIN_IMPORTANCE).max(MAX_IMPORTANCE);
/** Null keeps it for good. */
const ExpiresAt = z.number().int().positive().nullable();

const refuseSecret = (text: string): Effect.Effect<void, InvalidInput> => {
  const problem = secretProblem(text);
  return problem === undefined
    ? Effect.void
    : Effect.fail(new InvalidInput({ what: "memory", why: problem, code: "secret" }));
};

const refusePast = (expiresAt: number | null): Effect.Effect<void, InvalidInput> =>
  Effect.gen(function* () {
    if (expiresAt !== null && expiresAt <= (yield* Clock.currentTimeMillis))
      return yield* new InvalidInput({
        what: "memory",
        why: "the end date has passed",
        code: "pastDate",
      });
  });

export const GetMemoryInput = z
  .object({
    query: z.string().trim().max(SEARCH_MAX_CHARS).optional(),
    source: z.enum(SOURCES).optional(),
    durability: z.enum(DURABILITIES).optional(),
  })
  .default({});

/** What the assistant keeps, as it would read it now: expired memories are already gone to it. */
export const handleGetMemory = serverFn("getMemory")(function* (
  data: z.infer<typeof GetMemoryInput>,
) {
  const store = (yield* Database).assistant;
  const now = yield* Clock.currentTimeMillis;
  const [memories, total, goals, profile] = yield* Effect.all([
    store.memories({
      now,
      about: data.query === "" ? undefined : data.query,
      source: data.source,
      durability: data.durability,
    }),
    store.memories({ now }),
    store.doc(GOALS_NAMESPACE, GOALS_KEY),
    store.doc(PROFILE_NAMESPACE, PROFILE_KEY),
  ]);
  return {
    memories: memories.map((memory) => ({
      id: memory.id,
      text: memory.text,
      source: memory.source,
      importance: memory.importance,
      expiresAt: memory.expiresAt ?? null,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
      lastUsedAt: memory.lastUsedAt ?? null,
    })),
    total: total.length,
    goals: goals?.body ?? "",
    profile: profile?.body ?? "",
  };
});

export const AddMemoryInput = z.object({
  text: MemoryText,
  importance: Importance,
  expiresAt: ExpiresAt,
});

export const handleAddMemory = serverFn("addMemory")(function* (
  data: z.infer<typeof AddMemoryInput>,
) {
  yield* refuseSecret(data.text);
  yield* refusePast(data.expiresAt);
  const now = yield* Clock.currentTimeMillis;
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  yield* (yield* Database).assistant.putOwnMemory({
    id,
    text: data.text,
    source: "manual",
    importance: data.importance,
    expiresAt: data.expiresAt ?? undefined,
    createdAt: now,
    updatedAt: now,
  });
  return { id };
});

export const UpdateMemoryInput = AddMemoryInput.extend({ id: z.string().min(1) });

/** Keeps where the memory came from; the text is now the owner's. */
export const handleUpdateMemory = serverFn("updateMemory")(function* (
  data: z.infer<typeof UpdateMemoryInput>,
) {
  yield* refuseSecret(data.text);
  yield* refusePast(data.expiresAt);
  const store = (yield* Database).assistant;
  const existing = (yield* store.memories()).find((memory) => memory.id === data.id);
  if (existing === undefined) return yield* new InvalidInput({ what: "memory", why: "not found" });
  yield* store.putOwnMemory({
    ...existing,
    text: data.text,
    importance: data.importance,
    expiresAt: data.expiresAt ?? undefined,
    updatedAt: yield* Clock.currentTimeMillis,
  });
  return { id: data.id };
});

export const DeleteMemoryInput = z.object({ id: z.string().min(1) });

/**
 * The wake-ups that carry out the memories about to go, written ended: a repeating one would
 * otherwise stay scheduled until it next fired. One running right now is left to its run.
 */
const wakesServing = (ids: ((memory: string) => boolean) | undefined) =>
  Effect.gen(function* () {
    const pending = yield* (yield* Database).assistant.events({ status: "pending", kind: WAKE });
    return pending.flatMap((event) => {
      const memory = memoryOf(event);
      if (memory === undefined || event.claimedAt !== undefined) return [];
      if (ids !== undefined && !ids(memory)) return [];
      return [
        {
          event: { ...event, status: "cancelled" as const, reason: ENDED_WITH_MEMORY },
          task: wakeId(event),
        },
      ];
    });
  });

export const handleDeleteMemory = serverFn("deleteMemory")(function* (
  data: z.infer<typeof DeleteMemoryInput>,
) {
  const ending = yield* wakesServing((memory) => memory === data.id);
  yield* (yield* Database).assistant.deleteMemories(data.id, REMOVAL_NOTE, ending);
  return { id: data.id, endedTasks: ending.map(({ task }) => task) };
});

export const handleClearMemories = serverFn("clearMemories")(function* () {
  const ending = yield* wakesServing(undefined);
  yield* (yield* Database).assistant.deleteMemories(undefined, REMOVAL_NOTE, ending);
  return { cleared: true };
});

export const SetGoalsInput = z.object({ text: z.string().trim().max(DEFAULT_GOALS_MAX_CHARS) });

/** The owner's goals, in full; empty clears them. `propose_goals` stays the assistant's way. */
export const handleSetGoals = serverFn("setGoals")(function* (data: z.infer<typeof SetGoalsInput>) {
  yield* refuseSecret(data.text);
  yield* (yield* Database).assistant.putOwnDoc(GOALS_NAMESPACE, GOALS_KEY, data.text, REMOVAL_NOTE);
  return { text: data.text };
});

export const SetProfileInput = z.object({
  text: z.string().trim().max(DEFAULT_MEMORY_CONFIG.profileMaxChars),
});

/** The owner's correction of how the assistant sees them; its tidying rewrites it from there. */
export const handleSetProfile = serverFn("setProfile")(function* (
  data: z.infer<typeof SetProfileInput>,
) {
  yield* refuseSecret(data.text);
  yield* (yield* Database).assistant.putOwnDoc(
    PROFILE_NAMESPACE,
    PROFILE_KEY,
    data.text,
    REMOVAL_NOTE,
  );
  return { text: data.text };
});
