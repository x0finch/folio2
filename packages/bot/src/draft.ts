import { Effect } from "effect";
import type { BotContext, Draft, NewEvent, NewMemory, NewMessage, NewSeries } from "./capability";
import { MAIN_THREAD, type Policy } from "./constants";
import type { BotStore, EventQuery, PointQuery, StoreError, Trigger } from "./ports";
import { byImportance, matchesEvent, matchesMemory } from "./query";
import type {
  BotDoc,
  BotEvent,
  BotFile,
  BotFileInfo,
  BotMemory,
  BotMessage,
  BotSeries,
  Change,
  PointSpan,
  Provenance,
  SeriesPoint,
  SeriesSummary,
} from "./types";

type Reads = Pick<
  BotContext,
  "doc" | "docs" | "events" | "memories" | "series" | "points" | "files" | "file"
>;

const encoder = new TextEncoder();

/** UTF-8 bytes of a file's content, as the store counts its size. */
export const byteSize = (content: string): number => encoder.encode(content).length;

/** A file as listed. */
export const fileInfo = ({ content: _content, ...info }: BotFile): BotFileInfo => info;

/** The points that match a query, oldest first. */
export const selectPoints = (
  points: ReadonlyArray<SeriesPoint>,
  query: PointQuery = {},
): ReadonlyArray<SeriesPoint> => {
  const matching = points
    .filter(
      (point) =>
        (query.from === undefined || point.at >= query.from) &&
        (query.to === undefined || point.at <= query.to),
    )
    .toSorted((a, b) => a.at - b.at);
  return query.last === undefined ? matching : matching.slice(-query.last);
};

/** `points` after adding `added` (same time replaces), keeping the newest `keep`. */
export const mergePoints = (
  points: ReadonlyArray<SeriesPoint>,
  added: ReadonlyArray<SeriesPoint>,
  keep: number,
  replacing: ReadonlyArray<PointSpan> = [],
): ReadonlyArray<SeriesPoint> => {
  const kept = points.filter(
    (point) => !replacing.some((span) => point.at >= span.from && point.at <= span.to),
  );
  const byAt = new Map(kept.map((point) => [point.at, point]));
  for (const point of added) byAt.set(point.at, point);
  return [...byAt.values()].toSorted((a, b) => a.at - b.at).slice(-keep);
};

export const summarize = (
  series: BotSeries,
  points: ReadonlyArray<SeriesPoint>,
): SeriesSummary => ({
  ...series,
  points: points.length,
  first: points.at(0),
  last: points.at(-1),
});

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
  series: () => store.series(owner),
  points: (series, query) => store.points(owner, series, query),
  files: () => store.files(owner),
  file: (path) => store.file(owner, path),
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

  /** Whether this run deleted, defined or added to `name`, last change first. */
  const seriesChanges = (name: string) =>
    changes.filter(
      (change) =>
        (change._tag === "SeriesPut" && change.series.name === name) ||
        (change._tag === "SeriesDelete" && change.name === name) ||
        (change._tag === "PointsPut" && change.series === name),
    );

  /** A series' points as this run would leave them; the store's unless the run touched it. */
  const allPoints = (name: string): Effect.Effect<ReadonlyArray<SeriesPoint>, StoreError> => {
    const touched = seriesChanges(name);
    if (touched.length === 0) return base.points(name);
    const lastDelete = touched.findLastIndex((change) => change._tag === "SeriesDelete");
    const after = touched.slice(lastDelete + 1);
    const start = lastDelete === -1 ? base.points(name) : Effect.succeed([]);
    return Effect.map(start, (stored) =>
      after.reduce<ReadonlyArray<SeriesPoint>>(
        (points, change) =>
          change._tag === "PointsPut"
            ? mergePoints(points, change.points, change.keep, change.replacing)
            : points,
        stored,
      ),
    );
  };

  const points: Reads["points"] = (name, query) =>
    Effect.map(allPoints(name), (all) => selectPoints(all, query));

  const series: Reads["series"] = () =>
    Effect.gen(function* () {
      const byName = new Map((yield* base.series()).map((item) => [item.name, item]));
      const touched = new Set(
        changes.flatMap((change) =>
          change._tag === "SeriesPut"
            ? [change.series.name]
            : change._tag === "SeriesDelete"
              ? [change.name]
              : change._tag === "PointsPut"
                ? [change.series]
                : [],
        ),
      );
      for (const name of touched) {
        const last = seriesChanges(name)
          .filter((change) => change._tag !== "PointsPut")
          .at(-1);
        if (last?._tag === "SeriesDelete") {
          byName.delete(name);
          continue;
        }
        const definition = last?._tag === "SeriesPut" ? last.series : byName.get(name);
        if (definition === undefined) continue;
        byName.set(name, summarize(definition, yield* allPoints(name)));
      }
      return [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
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
    putSeries: (input: NewSeries) =>
      Effect.gen(function* () {
        const existing = (yield* series()).find((item) => item.name === input.name);
        const next: BotSeries = {
          owner,
          name: input.name,
          unit: input.unit,
          description: input.description,
          source: input.source,
          provenance: written,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        changes.push({ _tag: "SeriesPut", series: next });
        return summarize(next, yield* allPoints(input.name));
      }),
    deleteSeries: (name) => {
      changes.push({ _tag: "SeriesDelete", owner, name });
    },
    putPoints: (name, added, keep, replacing) => {
      if (added.length > 0)
        changes.push({
          _tag: "PointsPut",
          owner,
          series: name,
          points: added,
          keep,
          ...(replacing !== undefined && replacing.length > 0 && { replacing }),
        });
    },
    putFile: (path, content) => {
      const next: BotFile = {
        owner,
        path,
        content,
        size: byteSize(content),
        provenance: written,
        updatedAt: now,
      };
      changes.push({ _tag: "FilePut", file: next });
      return next;
    },
    deleteFile: (path) => {
      changes.push({ _tag: "FileDelete", owner, path });
    },
  };

  return { draft, reads: { doc, docs, events, memories, series, points, files, file } };
};
