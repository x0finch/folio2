import { Effect, Layer } from "effect";
import { fileInfo, mergePoints, selectPoints, summarize } from "../draft";
import { BotStore, StoreError } from "../ports";
import { matchesEvent, matchesMessage, rankMemories } from "../query";
import type {
  BotDoc,
  BotEvent,
  BotFile,
  BotMemory,
  BotMessage,
  BotSeries,
  Change,
  RunRecord,
  SeriesPoint,
} from "../types";

interface Tables {
  readonly events: Map<string, BotEvent>;
  readonly messages: Map<string, BotMessage>;
  readonly runs: Array<RunRecord>;
  readonly docs: Map<string, BotDoc>;
  readonly history: Array<BotDoc>;
  readonly memories: Map<string, BotMemory>;
  readonly series: Map<string, BotSeries>;
  readonly points: Map<string, ReadonlyArray<SeriesPoint>>;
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
    memories: new Map(),
    series: new Map(),
    points: new Map(),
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
      case "MemoryPut":
        tables.memories.set(rowKey(change.memory.owner, change.memory.id), change.memory);
        return;
      case "MemoryDelete":
        tables.memories.delete(rowKey(change.owner, change.id));
        return;
      case "SeriesPut": {
        const key = rowKey(change.series.owner, change.series.name);
        tables.series.set(key, change.series);
        if (!tables.points.has(key)) tables.points.set(key, []);
        return;
      }
      case "SeriesDelete":
        tables.series.delete(rowKey(change.owner, change.name));
        tables.points.delete(rowKey(change.owner, change.name));
        return;
      case "PointsPut": {
        const key = rowKey(change.owner, change.series);
        tables.points.set(
          key,
          mergePoints(tables.points.get(key) ?? [], change.points, change.keep, change.replacing),
        );
        return;
      }
      case "FilePut":
        tables.files.set(rowKey(change.file.owner, change.file.path), change.file);
        return;
      case "FileDelete":
        tables.files.delete(rowKey(change.owner, change.path));
        return;
      case "MemoryTouch":
        for (const id of change.ids) {
          const key = rowKey(change.owner, id);
          const memory = tables.memories.get(key);
          if (memory !== undefined) tables.memories.set(key, { ...memory, lastUsedAt: change.at });
        }
        return;
    }
  };

  const ofOwner = <A extends { readonly owner: string }>(rows: Iterable<A>, owner: string) =>
    [...rows].filter((row) => row.owner === owner);

  return BotStore.of({
    commit: (changes) =>
      Effect.gen(function* () {
        // As the database's foreign key: points of a series that will not exist refuse the commit.
        const defined = new Set(
          [...tables.series.values()].map((series) => rowKey(series.owner, series.name)),
        );
        for (const change of changes) {
          if (change._tag === "SeriesPut")
            defined.add(rowKey(change.series.owner, change.series.name));
          if (change._tag === "SeriesDelete") defined.delete(rowKey(change.owner, change.name));
          if (change._tag === "PointsPut" && !defined.has(rowKey(change.owner, change.series)))
            return yield* new StoreError({ op: "commit", detail: `no series ${change.series}` });
        }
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
    memories: (owner, query) =>
      Effect.sync(() => rankMemories(ofOwner(tables.memories.values(), owner), query)),
    series: (owner) =>
      Effect.sync(() =>
        ofOwner(tables.series.values(), owner)
          .map((series) => summarize(series, tables.points.get(rowKey(owner, series.name)) ?? []))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
      ),
    points: (owner, series, query) =>
      Effect.sync(() => selectPoints(tables.points.get(rowKey(owner, series)) ?? [], query)),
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
        for (const table of [
          tables.events,
          tables.messages,
          tables.docs,
          tables.memories,
          tables.series,
          tables.files,
        ]) {
          for (const [key, row] of table) if (row.owner === owner) table.delete(key);
        }
        for (const key of tables.points.keys())
          if (key.startsWith(`${owner}\n`)) tables.points.delete(key);
        for (const list of [tables.runs, tables.history] as Array<Array<{ owner: string }>>) {
          list.splice(0, list.length, ...list.filter((row) => row.owner !== owner));
        }
      }),
  });
};

export const memoryStoreLayer = (store: BotStore["Service"] = makeMemoryStore()) =>
  Layer.succeed(BotStore, store);
