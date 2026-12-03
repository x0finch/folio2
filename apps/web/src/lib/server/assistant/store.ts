import { BotStore, type Change, StoreError } from "@folio/bot";
import { Database, type DbRequest, GlobalDatabase } from "@folio/db";
import { Cause, Effect, Layer } from "effect";
import { forUser, withGlobalDb } from "@/lib/server/runtime";

// The kernel's store on Postgres. Every op runs as the owner it names, through the same user-scoped
// `Database` the pages use, so one owner's bot cannot read or write another's rows.

// The driver's own message names the violated constraint; drizzle's wrapper would add the statement's
// parameters, which hold the owner's conversation.
const describe = (failure: unknown): string => {
  if (!(failure instanceof Error)) return "failed";
  return failure.cause instanceof Error ? failure.cause.message : failure.message;
};

/** A database failure is a `StoreError` to the kernel: a defect would end the host's tick loop. */
const asStoreError =
  (op: string) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, StoreError> =>
    effect.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.fail(new StoreError({ op, detail: describe(Cause.squash(cause)) })),
      ),
    ) as Effect.Effect<A, StoreError>;

const asOwner = <A>(
  owner: string,
  op: string,
  read: (store: Database["Service"]["assistant"]) => Effect.Effect<A, never, DbRequest>,
): Effect.Effect<A, StoreError> =>
  forUser(
    owner,
    Effect.flatMap(Database, (db) => read(db.assistant)),
  ).pipe(asStoreError(op));

const ownerOf = (change: Change): string => {
  switch (change._tag) {
    case "EventInsert":
    case "EventUpdate":
      return change.event.owner;
    case "MessagePut":
      return change.message.owner;
    case "DocPut":
      return change.doc.owner;
    case "DocDelete":
    case "MemoryDelete":
    case "MemoryTouch":
    case "SeriesDelete":
    case "PointsPut":
    case "FileDelete":
      return change.owner;
    case "FilePut":
      return change.file.owner;
    case "RunPut":
      return change.run.owner;
    case "MemoryPut":
      return change.memory.owner;
    case "SeriesPut":
      return change.series.owner;
  }
};

const byOwner = (changes: ReadonlyArray<Change>): Map<string, Array<Change>> => {
  const groups = new Map<string, Array<Change>>();
  for (const change of changes) {
    const owner = ownerOf(change);
    const group = groups.get(owner);
    if (group) group.push(change);
    else groups.set(owner, [change]);
  }
  return groups;
};

export const postgresBotStore = (): BotStore["Service"] =>
  BotStore.of({
    commit: (changes) => {
      const groups = byOwner(changes);
      if (groups.size === 0) return Effect.succeed([]);
      const [owner, own] = [...groups][0] ?? ["", []];
      // A bot commits only its own owner's rows; one transaction cannot span two users' locks.
      if (groups.size > 1)
        return Effect.fail(new StoreError({ op: "commit", detail: "changes for several owners" }));
      return asOwner(owner, "commit", (store) => store.commit(own));
    },
    events: (owner, query) => asOwner(owner, "events", (store) => store.events(query)),
    messages: (owner, query) => asOwner(owner, "messages", (store) => store.messages(query)),
    runs: (owner, limit) => asOwner(owner, "runs", (store) => store.runs(limit)),
    doc: (owner, namespace, key) => asOwner(owner, "doc", (store) => store.doc(namespace, key)),
    docs: (owner, namespace) => asOwner(owner, "docs", (store) => store.docs(namespace)),
    docHistory: (owner, namespace, key) =>
      asOwner(owner, "docHistory", (store) => store.docHistory(namespace, key)),
    memories: (owner, query) => asOwner(owner, "memories", (store) => store.memories(query)),
    series: (owner) => asOwner(owner, "series", (store) => store.series()),
    points: (owner, series, query) =>
      asOwner(owner, "points", (store) => store.points(series, query)),
    files: (owner) => asOwner(owner, "files", (store) => store.files()),
    file: (owner, path) => asOwner(owner, "file", (store) => store.file(path)),
    owners: withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.assistant.owners())).pipe(
      asStoreError("owners"),
    ),
    deleteOwner: (owner) => asOwner(owner, "deleteOwner", (store) => store.deleteAll()),
  });

export const postgresBotStoreLayer: Layer.Layer<BotStore> = Layer.sync(BotStore, postgresBotStore);

/** Stands for the owner in reads already scoped to the current user. */
export const CURRENT_USER = "current-user";

/**
 * The store's reads for the timeline, as the request's own user: a handler reads its user's
 * assistant without knowing who that is, and without asking the host for a bot.
 */
export const currentUserTimelineStore: Effect.Effect<
  Pick<BotStore["Service"], "runs" | "events" | "messages">,
  never,
  Database | DbRequest
> = Effect.gen(function* () {
  const store = (yield* Database).assistant;
  const request = yield* Effect.context<DbRequest>();
  return {
    runs: (_owner, limit) => Effect.provide(store.runs(limit), request),
    events: (_owner, query) => Effect.provide(store.events(query), request),
    messages: (_owner, query) => Effect.provide(store.messages(query), request),
  };
});
