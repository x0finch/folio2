import { Effect, Layer } from "effect";
import { fileInfo } from "../draft";
import { BotStore } from "../ports";
import { matchesEvent, matchesMessage } from "../query";
import type { BotDoc, BotEvent, BotFile, BotMessage, Change, RunRecord } from "../types";

interface Tables {
  readonly events: Map<string, BotEvent>;
  readonly messages: Map<string, BotMessage>;
  readonly runs: Array<RunRecord>;
  readonly docs: Map<string, BotDoc>;
  readonly history: Array<BotDoc>;
  readonly files: Map<string, BotFile>;
}

const docKey = (owner: string, namespace: string, key: string) => `${owner}\n${namespace}\n${key}`;
const rowKey = (owner: string, id: string) => `${owner}\n${id}`;

/**
 * A `BotStore` in memory. The tables outlive any bot built on it, so a test "restarts" by
 * building a new bot over the same store.
 */
export const makeMemoryStore = (): BotStore["Service"] => {
  const tables: Tables = {
    events: new Map(),
    messages: new Map(),
    runs: [],
    docs: new Map(),
    history: [],
    files: new Map(),
  };

  const apply = (change: Change, duplicates: Array<string>) => {
    switch (change._tag) {
      case "EventInsert": {
        const key = rowKey(change.event.owner, change.event.id);
        if (tables.events.has(key)) duplicates.push(change.event.id);
        else tables.events.set(key, change.event);
        return;
      }
      case "EventUpdate":
        tables.events.set(rowKey(change.event.owner, change.event.id), change.event);
        return;
      case "EventDelete":
        tables.events.delete(rowKey(change.owner, change.id));
        return;
      case "MessagePut":
        tables.messages.set(rowKey(change.message.owner, change.message.id), change.message);
        return;
      case "DocPut":
        tables.docs.set(docKey(change.doc.owner, change.doc.namespace, change.doc.key), change.doc);
        tables.history.push(change.doc);
        return;
      case "DocDelete":
        tables.docs.delete(docKey(change.owner, change.namespace, change.key));
        return;
      case "RunPut":
        tables.runs.push(change.run);
        return;
      case "FilePut":
        tables.files.set(rowKey(change.file.owner, change.file.path), change.file);
        return;
      case "FileDelete":
        tables.files.delete(rowKey(change.owner, change.path));
        return;
    }
  };

  const ofOwner = <A extends { readonly owner: string }>(rows: Iterable<A>, owner: string) =>
    [...rows].filter((row) => row.owner === owner);

  return BotStore.of({
    commit: (changes) =>
      Effect.sync(() => {
        const duplicates: Array<string> = [];
        for (const change of changes) apply(change, duplicates);
        return duplicates;
      }),
    events: (owner, query) =>
      Effect.sync(() =>
        ofOwner(tables.events.values(), owner).filter((event) => matchesEvent(event, query)),
      ),
    messages: (owner, query) =>
      Effect.sync(() =>
        ofOwner(tables.messages.values(), owner).filter((message) =>
          matchesMessage(message, query),
        ),
      ),
    runs: (owner, limit) =>
      Effect.sync(() => ofOwner(tables.runs, owner).toReversed().slice(0, limit)),
    doc: (owner, namespace, key) =>
      Effect.sync(() => tables.docs.get(docKey(owner, namespace, key))),
    docs: (owner, namespace) =>
      Effect.sync(() =>
        ofOwner(tables.docs.values(), owner).filter(
          (doc) => namespace === undefined || doc.namespace === namespace,
        ),
      ),
    docHistory: (owner, namespace, key) =>
      Effect.sync(() =>
        ofOwner(tables.history, owner).filter(
          (doc) => doc.namespace === namespace && doc.key === key,
        ),
      ),
    files: (owner) =>
      Effect.sync(() =>
        ofOwner(tables.files.values(), owner)
          .map(fileInfo)
          .toSorted((a, b) => a.path.localeCompare(b.path)),
      ),
    file: (owner, path) => Effect.sync(() => tables.files.get(rowKey(owner, path))),
    owners: Effect.sync(() => [
      ...new Set([...tables.events.values()].map((event) => event.owner)),
    ]),
    deleteOwner: (owner) =>
      Effect.sync(() => {
        for (const table of [tables.events, tables.messages, tables.docs, tables.files]) {
          for (const [key, row] of table) if (row.owner === owner) table.delete(key);
        }
        for (const list of [tables.runs, tables.history] as Array<Array<{ owner: string }>>) {
          list.splice(0, list.length, ...list.filter((row) => row.owner !== owner));
        }
      }),
  });
};

export const memoryStoreLayer = (store: BotStore["Service"] = makeMemoryStore()) =>
  Layer.succeed(BotStore, store);
