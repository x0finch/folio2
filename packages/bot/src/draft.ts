import { Effect } from "effect";
import type { BotContext, Draft, NewEvent, NewMessage } from "./capability";
import { MAIN_THREAD, type Policy } from "./constants";
import type { BotStore, EventQuery, Trigger } from "./ports";
import { matchesEvent } from "./query";
import type {
  BotDoc,
  BotEvent,
  BotFile,
  BotFileInfo,
  BotMessage,
  Change,
  Provenance,
} from "./types";

type Reads = Pick<BotContext, "doc" | "docs" | "events" | "files" | "file">;

const encoder = new TextEncoder();

/** UTF-8 bytes of a file's content, as the store counts its size. */
export const byteSize = (content: string): number => encoder.encode(content).length;

/** A file as listed. */
export const fileInfo = ({ content: _content, ...info }: BotFile): BotFileInfo => info;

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
  files: () => store.files(owner),
  file: (path) => store.file(owner, path),
});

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

  /** This run's file writes by path, a deleted one as null. */
  const pendingFiles = (): Map<string, BotFile | null> => {
    const byPath = new Map<string, BotFile | null>();
    for (const change of changes) {
      if (change._tag === "FilePut") byPath.set(change.file.path, change.file);
      if (change._tag === "FileDelete") byPath.set(change.path, null);
    }
    return byPath;
  };

  const file: Reads["file"] = (path) => {
    const pending = pendingFiles();
    if (!pending.has(path)) return base.file(path);
    return Effect.succeed(pending.get(path) ?? undefined);
  };

  const files: Reads["files"] = () =>
    Effect.map(base.files(), (stored) => {
      const byPath = new Map(stored.map((item) => [item.path, item]));
      for (const [path, written] of pendingFiles()) {
        if (written === null) byPath.delete(path);
        else byPath.set(path, fileInfo(written));
      }
      return [...byPath.values()].toSorted((a, b) => a.path.localeCompare(b.path));
    });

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
    putFile: (path, content, history) => {
      const next: BotFile = {
        owner,
        path,
        content,
        size: byteSize(content),
        provenance: written,
        updatedAt: now,
      };
      changes.push({ _tag: "FilePut", file: next, ...(history === true && { history }) });
      return next;
    },
    deleteFile: (path) => {
      changes.push({ _tag: "FileDelete", owner, path });
    },
  };

  return { draft, reads: { doc, docs, events, files, file } };
};
