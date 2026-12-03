import { Effect } from "effect";
import type { BotContext, Draft, NewEvent, NewMemory, NewMessage } from "./capability";
import { MAIN_THREAD, type Policy } from "./constants";
import type { BotStore, EventQuery, Trigger } from "./ports";
import { byImportance, matchesEvent, matchesMemory } from "./query";
import type { BotDoc, BotEvent, BotMemory, BotMessage, Change, Provenance } from "./types";

type Reads = Pick<BotContext, "doc" | "docs" | "events" | "memories">;

/** Reads of one bot straight from the store. */
export const storeContext = (
  store: BotStore["Service"],
  owner: string,
  now: number,
): BotContext => ({
  owner,
  now,
  doc: (namespace, key) => store.doc(owner, namespace, key),
  docs: (namespace) => store.docs(owner, namespace),
  docHistory: (namespace, key) => store.docHistory(owner, namespace, key),
  events: (query) => store.events(owner, query),
  messages: (query) => store.messages(owner, query),
  runs: (limit) => store.runs(owner, limit),
  memories: ({ includeExpired, ...query } = {}) =>
    store.memories(owner, { ...query, now: includeExpired === true ? undefined : now }),
});

const MEMORY_ID_CHARS = 8;

/** Short, because the brain reads and repeats them. */
const newMemoryId = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, MEMORY_ID_CHARS);

interface DraftInput {
  readonly base: BotContext;
  readonly runId: string;
  readonly trigger: Trigger;
  readonly replyTo: string;
  readonly outsideTools: Policy["outsideTools"];
}

export const makeDraft = ({
  base,
  runId,
  trigger,
  replyTo,
  outsideTools,
}: DraftInput): { readonly draft: Draft; readonly reads: Reads } => {
  const { owner, now } = base;
  // An owner-started run is still the bot acting: what it writes is not the owner's words.
  const written: Provenance = trigger.provenance === "outside" ? "outside" : "self";
  // An event carries a restriction, not content: with tools open to outside-started runs there is
  // none to pass on, and the label would only spread down every chain of wake-ups.
  const scheduled: Provenance = outsideTools === "closed" ? written : "self";
  const changes: Array<Change> = [];
  let sequence = 0;
  const nextId = (prefix: string) => `${runId}:${prefix}${++sequence}`;

  const pendingDoc = (namespace: string, key: string): BotDoc | null | undefined => {
    for (const change of changes.toReversed()) {
      if (change._tag === "DocPut" && change.doc.namespace === namespace && change.doc.key === key)
        return change.doc;
      if (change._tag === "DocDelete" && change.namespace === namespace && change.key === key)
        return null;
    }
    return undefined;
  };

  const doc: Reads["doc"] = (namespace, key) => {
    const pending = pendingDoc(namespace, key);
    if (pending === undefined) return base.doc(namespace, key);
    return Effect.succeed(pending ?? undefined);
  };

  const docs: Reads["docs"] = (namespace) =>
    Effect.map(base.docs(namespace), (stored) => {
      const byKey = new Map(stored.map((item) => [item.key, item]));
      for (const change of changes) {
        if (change._tag === "DocPut" && change.doc.namespace === namespace)
          byKey.set(change.doc.key, change.doc);
        if (change._tag === "DocDelete" && change.namespace === namespace) byKey.delete(change.key);
      }
      return [...byKey.values()];
    });

  const events: Reads["events"] = (query?: EventQuery) =>
    Effect.map(base.events(), (stored) => {
      const byId = new Map(stored.map((event) => [event.id, event]));
      for (const change of changes) {
        if (change._tag === "EventInsert" && !byId.has(change.event.id))
          byId.set(change.event.id, change.event);
        if (change._tag === "EventUpdate") byId.set(change.event.id, change.event);
      }
      return [...byId.values()].filter((event) => matchesEvent(event, query));
    });

  /** This run's memory writes by id, a deleted one as null. */
  const pendingMemories = (): Map<string, BotMemory | null> => {
    const byId = new Map<string, BotMemory | null>();
    for (const change of changes) {
      if (change._tag === "MemoryPut") byId.set(change.memory.id, change.memory);
      if (change._tag === "MemoryDelete") byId.set(change.id, null);
    }
    return byId;
  };

  const memories: Reads["memories"] = (query = {}) => {
    const pending = pendingMemories();
    const { limit } = query;
    return Effect.map(
      base.memories({ ...query, limit: limit === undefined ? undefined : limit + pending.size }),
      (stored) => {
        const kept = stored.filter((memory) => !pending.has(memory.id));
        const written = [...pending.values()].filter(
          (memory): memory is BotMemory => memory !== null && matchesMemory(memory, query),
        );
        // What this run just wrote is what it is most likely asking about.
        const merged =
          query.about === undefined
            ? [...kept, ...written].toSorted(byImportance)
            : [...written, ...kept];
        return limit === undefined ? merged : merged.slice(0, limit);
      },
    );
  };

  const draft: Draft = {
    changes: () => changes,
    add: (change) => {
      changes.push(change);
    },
    putDoc: (namespace, key, body, provenance) =>
      Effect.gen(function* () {
        const current = yield* doc(namespace, key);
        // A document deleted and written again continues its version line, so history stays ordered.
        const last = current ?? (yield* base.docHistory(namespace, key)).at(-1);
        const next: BotDoc = {
          owner,
          namespace,
          key,
          body,
          version: (last?.version ?? 0) + 1,
          provenance: provenance ?? written,
          updatedAt: now,
        };
        changes.push({ _tag: "DocPut", doc: next });
        return next;
      }),
    deleteDoc: (namespace, key) => {
      changes.push({ _tag: "DocDelete", owner, namespace, key });
    },
    insertEvent: (input: NewEvent) => {
      // Built field by field, with no `model`: what a run schedules is the bot's own, and its own
      // runs use the owner's default, not the pick of the conversation that set them.
      const event: BotEvent = {
        id: input.id ?? nextId("e"),
        owner,
        kind: input.kind,
        thread: input.thread ?? MAIN_THREAD,
        provenance: input.provenance ?? scheduled,
        dueAt: input.dueAt,
        createdAt: now,
        status: "pending",
        attempts: 0,
        text: input.text,
        payload: input.payload,
        // What a private run sets up carries what was said in it, so it stays private too.
        ...((input.private ?? trigger.private) && { private: true }),
      };
      changes.push({ _tag: "EventInsert", event });
      return event;
    },
    updateEvent: (event) => {
      changes.push({ _tag: "EventUpdate", event });
    },
    send: (input: NewMessage) => {
      const message: BotMessage = {
        id: nextId("m"),
        owner,
        thread: input.thread ?? trigger.thread,
        to: input.to ?? replyTo,
        text: input.text,
        provenance: input.provenance ?? written,
        runId,
        reply: input.reply ?? false,
        system: input.system,
        urgent: input.urgent,
        status: "pending",
        attempts: 0,
        dueAt: now,
        createdAt: now,
        ...(trigger.private && { private: true }),
      };
      changes.push({ _tag: "MessagePut", message });
      return message;
    },
    putMemory: (input: NewMemory) =>
      Effect.gen(function* () {
        const existing =
          input.id === undefined
            ? undefined
            : (yield* memories({ includeExpired: true })).find((memory) => memory.id === input.id);
        const memory: BotMemory = {
          id: input.id ?? newMemoryId(),
          owner,
          text: input.text,
          source: input.source,
          importance: input.importance,
          expiresAt: input.expiresAt,
          provenance: input.provenance ?? written,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          lastUsedAt: existing?.lastUsedAt,
        };
        changes.push({ _tag: "MemoryPut", memory });
        return memory;
      }),
    restoreMemory: (memory) => {
      changes.push({ _tag: "MemoryPut", memory });
    },
    deleteMemory: (id) => {
      changes.push({ _tag: "MemoryDelete", owner, id });
    },
    touchMemories: (ids) => {
      if (ids.length > 0) changes.push({ _tag: "MemoryTouch", owner, ids, at: now });
    },
  };

  return { draft, reads: { doc, docs, events, memories } };
};
