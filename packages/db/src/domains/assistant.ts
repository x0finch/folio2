import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Clock, Effect } from "effect";
import type { DbClient } from "../client";
import type { Drizzle } from "../connect";
import {
  assistantChannels,
  assistantDocs,
  assistantDocVersions,
  assistantEvents,
  assistantFiles,
  assistantMcpServers,
  assistantMemories,
  assistantMessages,
  assistantRuns,
  assistantSeries,
  assistantSeriesPoints,
  assistantSettings,
  modelKeys,
  user,
} from "../schema";

// The assistant's store, row for row the shapes of `@folio/bot`'s `BotStore` (declared here so db
// depends on no bot package), plus its settings and the owner's model keys. `owner` on a row is
// always the current user: it is read back from `CurrentUser`, and a change naming anyone else is
// refused before anything is written.

export type AssistantProvenance = "owner" | "self" | "outside";

/**
 * A document the owner's removals are noted in, newest last, as `{ at, text, memory }` for a memory
 * or `{ at, text, doc, key }` for a document: a removal leaves nothing else to read.
 */
interface RemovalNote {
  readonly namespace: string;
  readonly key: string;
  readonly keep: number;
}

interface Removal {
  readonly at: number;
  readonly text: string;
  readonly memory?: string;
  readonly doc?: string;
  readonly key?: string;
  /** A task (a wake-up) by its id, with what the owner did to it. */
  readonly task?: string;
  readonly change?: "removed" | "paused" | "resumed" | "ended";
  /** A series the owner deleted, by its name. */
  readonly series?: string;
  /** A file the owner deleted, by its path. */
  readonly file?: string;
}
type AssistantEventStatus = "pending" | "done" | "dead" | "cancelled";
type AssistantMessageStatus = "pending" | "sending" | "sent" | "failed" | "unknown" | "dropped";
type AssistantRunStatus = "ok" | "skipped" | "failed" | "stopped";

export interface AssistantEvent {
  readonly id: string;
  readonly owner: string;
  readonly kind: string;
  readonly thread: string;
  readonly provenance: AssistantProvenance;
  readonly dueAt: number;
  readonly createdAt: number;
  readonly status: AssistantEventStatus;
  readonly attempts: number;
  readonly claimedAt?: number | undefined;
  readonly text?: string | undefined;
  readonly source?: string | undefined;
  readonly payload?: unknown;
  readonly reason?: string | undefined;
  readonly model?: string | undefined;
  readonly private?: boolean | undefined;
}

export interface AssistantMessage {
  readonly id: string;
  readonly owner: string;
  readonly thread: string;
  readonly to: string;
  readonly text: string;
  readonly provenance: AssistantProvenance;
  readonly runId: string;
  readonly reply: boolean;
  readonly system?: boolean | undefined;
  readonly urgent?: boolean | undefined;
  readonly status: AssistantMessageStatus;
  readonly attempts: number;
  readonly dueAt: number;
  readonly createdAt: number;
  readonly sentAt?: number | undefined;
  readonly reason?: string | undefined;
  readonly private?: boolean | undefined;
}

export interface AssistantRun {
  readonly id: string;
  readonly owner: string;
  readonly kind: string;
  readonly thread: string;
  readonly provenance: AssistantProvenance;
  readonly eventIds: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly status: AssistantRunStatus;
  readonly error?: string | undefined;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly ok: boolean;
    readonly args?: string | undefined;
    readonly result?: string | undefined;
  }>;
  readonly messageIds: ReadonlyArray<string>;
  readonly summary: string;
  readonly model?: string | undefined;
  readonly private?: boolean | undefined;
}

export interface AssistantDoc {
  readonly owner: string;
  readonly namespace: string;
  readonly key: string;
  readonly body: string;
  readonly version: number;
  readonly provenance: AssistantProvenance;
  readonly updatedAt: number;
}

type AssistantMemorySource = "owner" | "bot" | "manual";

export interface AssistantMemory {
  readonly id: string;
  readonly owner: string;
  readonly text: string;
  readonly source: AssistantMemorySource;
  readonly importance: number;
  readonly expiresAt?: number | undefined;
  readonly provenance: AssistantProvenance;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastUsedAt?: number | undefined;
}

interface AssistantSeries {
  readonly owner: string;
  readonly name: string;
  readonly unit: string;
  readonly description: string;
  readonly source: string;
  readonly provenance: AssistantProvenance;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AssistantFile {
  readonly owner: string;
  readonly path: string;
  readonly content: string;
  readonly size: number;
  readonly provenance: AssistantProvenance;
  readonly updatedAt: number;
}

export type AssistantFileInfo = Omit<AssistantFile, "content">;

export interface AssistantSeriesPoint {
  readonly at: number;
  readonly value: number;
  readonly source?: string | undefined;
}

export interface AssistantSeriesSummary extends AssistantSeries {
  readonly points: number;
  readonly first?: AssistantSeriesPoint | undefined;
  readonly last?: AssistantSeriesPoint | undefined;
}

export interface AssistantPointQuery {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  /** Only the newest this many of what matches. */
  readonly last?: number | undefined;
}

export interface AssistantMemoryQuery {
  /** Leaves out what expired at or before it; absent keeps everything. */
  readonly now?: number | undefined;
  /** Only full-text matches of these words, best first. */
  readonly about?: string | undefined;
  readonly source?: AssistantMemorySource | undefined;
  readonly durability?: "permanent" | "temporary" | undefined;
  readonly minImportance?: number | undefined;
  readonly limit?: number | undefined;
}

export type AssistantChange =
  | { readonly _tag: "EventInsert"; readonly event: AssistantEvent }
  | { readonly _tag: "EventUpdate"; readonly event: AssistantEvent }
  | { readonly _tag: "MessagePut"; readonly message: AssistantMessage }
  | { readonly _tag: "DocPut"; readonly doc: AssistantDoc }
  | {
      readonly _tag: "DocDelete";
      readonly owner: string;
      readonly namespace: string;
      readonly key: string;
    }
  | { readonly _tag: "RunPut"; readonly run: AssistantRun }
  | { readonly _tag: "MemoryPut"; readonly memory: AssistantMemory }
  | { readonly _tag: "MemoryDelete"; readonly owner: string; readonly id: string }
  | { readonly _tag: "SeriesPut"; readonly series: AssistantSeries }
  | { readonly _tag: "SeriesDelete"; readonly owner: string; readonly name: string }
  | { readonly _tag: "FilePut"; readonly file: AssistantFile }
  | { readonly _tag: "FileDelete"; readonly owner: string; readonly path: string }
  | {
      readonly _tag: "PointsPut";
      readonly owner: string;
      readonly series: string;
      readonly points: ReadonlyArray<AssistantSeriesPoint>;
      readonly keep: number;
      /** Spans, both ends included, whose stored points go before the new ones are added. */
      readonly replacing?:
        | ReadonlyArray<{ readonly from: number; readonly to: number }>
        | undefined;
    }
  | {
      readonly _tag: "MemoryTouch";
      readonly owner: string;
      readonly ids: ReadonlyArray<string>;
      readonly at: number;
    };

export interface AssistantEventQuery {
  readonly status?: AssistantEventStatus | undefined;
  readonly kind?: string | undefined;
  readonly thread?: string | undefined;
  readonly dueBefore?: number | undefined;
}

export interface AssistantMessageQuery {
  readonly status?: AssistantMessageStatus | undefined;
  readonly thread?: string | undefined;
  readonly dueBefore?: number | undefined;
}

export interface AssistantSettingsView {
  readonly defaultModel: string | null;
  readonly timeZone: string | null;
  readonly currency: string | null;
  readonly name: string | null;
  readonly choreModel: string | null;
}

export interface AssistantSettingsPatch {
  readonly defaultModel?: string | null;
  readonly timeZone?: string | null;
  readonly currency?: string | null;
  readonly name?: string | null;
  readonly choreModel?: string | null;
}

/** A connected MCP server as stored; `sealedToken` never leaves the server. */
export type AssistantMcpServerRow = Omit<typeof assistantMcpServers.$inferSelect, "userId">;

/** A server to write: its name and any fields to change; absent fields keep their value. */
export type AssistantMcpServerInput = Pick<AssistantMcpServerRow, "name"> &
  Partial<Omit<AssistantMcpServerRow, "name" | "createdAt" | "updatedAt">>;

/** A stored key as the app opens it; `sealedKey` never leaves the server. */
export interface ModelKeyRow {
  readonly provider: string;
  readonly sealedKey: string;
  readonly last4: string;
  readonly updatedAt: number;
  readonly checkedAt: number | null;
  readonly checkOk: boolean | null;
  readonly checkDetail: string | null;
}

export type ModelKeyInput = Omit<ModelKeyRow, "updatedAt">;

/** A channel as stored; `sealedSecret` and the hashes never leave the server. */
export type AssistantChannelRow = Omit<typeof assistantChannels.$inferSelect, "userId">;

/** A channel to write: every field but its owner and write times; absent fields keep their value. */
export type AssistantChannelInput = Pick<AssistantChannelRow, "kind"> &
  Partial<Omit<AssistantChannelRow, "kind" | "isDefault" | "createdAt" | "updatedAt">>;

const NO_SETTINGS: AssistantSettingsView = {
  defaultModel: null,
  timeZone: null,
  currency: null,
  name: null,
  choreModel: null,
};

const json = (value: unknown): string | null =>
  value === undefined ? null : (JSON.stringify(value) ?? null);
const parsed = (text: string | null): unknown => (text === null ? undefined : JSON.parse(text));
const optional = <A>(value: A | null): A | undefined => value ?? undefined;

type EventRow = typeof assistantEvents.$inferSelect;
type MessageRow = typeof assistantMessages.$inferSelect;
type RunRow = typeof assistantRuns.$inferSelect;
type DocRow = typeof assistantDocs.$inferSelect | typeof assistantDocVersions.$inferSelect;

const toEvent = (row: EventRow): AssistantEvent => ({
  id: row.id,
  owner: row.userId,
  kind: row.kind,
  thread: row.thread,
  provenance: row.provenance as AssistantProvenance,
  dueAt: row.dueAt,
  createdAt: row.createdAt,
  status: row.status as AssistantEventStatus,
  attempts: row.attempts,
  claimedAt: optional(row.claimedAt),
  text: optional(row.text),
  source: optional(row.source),
  payload: parsed(row.payload),
  reason: optional(row.reason),
  model: optional(row.model),
  private: optional(row.private),
});

const eventColumns = (event: AssistantEvent) => ({
  kind: event.kind,
  thread: event.thread,
  provenance: event.provenance,
  dueAt: event.dueAt,
  createdAt: event.createdAt,
  status: event.status,
  attempts: event.attempts,
  claimedAt: event.claimedAt ?? null,
  text: event.text ?? null,
  source: event.source ?? null,
  payload: json(event.payload),
  reason: event.reason ?? null,
  model: event.model ?? null,
  private: event.private ?? null,
});

const toMessage = (row: MessageRow): AssistantMessage => ({
  id: row.id,
  owner: row.userId,
  thread: row.thread,
  to: row.recipient,
  text: row.text,
  provenance: row.provenance as AssistantProvenance,
  runId: row.runId,
  reply: row.reply,
  system: optional(row.system),
  urgent: optional(row.urgent),
  status: row.status as AssistantMessageStatus,
  attempts: row.attempts,
  dueAt: row.dueAt,
  createdAt: row.createdAt,
  sentAt: optional(row.sentAt),
  reason: optional(row.reason),
  private: optional(row.private),
});

const messageColumns = (message: AssistantMessage) => ({
  thread: message.thread,
  recipient: message.to,
  text: message.text,
  provenance: message.provenance,
  runId: message.runId,
  reply: message.reply,
  system: message.system ?? null,
  urgent: message.urgent ?? null,
  status: message.status,
  attempts: message.attempts,
  dueAt: message.dueAt,
  createdAt: message.createdAt,
  sentAt: message.sentAt ?? null,
  reason: message.reason ?? null,
  private: message.private ?? null,
});

const toRun = (row: RunRow): AssistantRun => ({
  id: row.id,
  owner: row.userId,
  kind: row.kind,
  thread: row.thread,
  provenance: row.provenance as AssistantProvenance,
  eventIds: JSON.parse(row.eventIds) as string[],
  startedAt: row.startedAt,
  endedAt: row.endedAt,
  status: row.status as AssistantRunStatus,
  error: optional(row.error),
  usage: { inputTokens: row.inputTokens, outputTokens: row.outputTokens },
  toolCalls: JSON.parse(row.toolCalls) as AssistantRun["toolCalls"],
  messageIds: JSON.parse(row.messageIds) as string[],
  summary: row.summary,
  model: optional(row.model),
  private: optional(row.private),
});

const toDoc = (row: DocRow): AssistantDoc => ({
  owner: row.userId,
  namespace: row.namespace,
  key: row.key,
  body: row.body,
  version: row.version,
  provenance: row.provenance as AssistantProvenance,
  updatedAt: row.updatedAt,
});

const toPoint = (row: typeof assistantSeriesPoints.$inferSelect): AssistantSeriesPoint => ({
  at: row.at,
  value: row.value,
  source: optional(row.source),
});

type MemoryRow = Omit<typeof assistantMemories.$inferSelect, "search">;

const toMemory = (row: MemoryRow): AssistantMemory => ({
  id: row.id,
  owner: row.userId,
  text: row.text,
  source: row.source as AssistantMemorySource,
  importance: row.importance,
  expiresAt: optional(row.expiresAt),
  provenance: row.provenance as AssistantProvenance,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  lastUsedAt: optional(row.lastUsedAt),
});

const memoryColumns = (memory: AssistantMemory) => ({
  text: memory.text,
  source: memory.source,
  importance: memory.importance,
  expiresAt: memory.expiresAt ?? null,
  provenance: memory.provenance,
  createdAt: memory.createdAt,
  updatedAt: memory.updatedAt,
  lastUsedAt: memory.lastUsedAt ?? null,
});

// Everything but the search vector, which only the database reads.
const memorySelection = {
  userId: assistantMemories.userId,
  id: assistantMemories.id,
  text: assistantMemories.text,
  source: assistantMemories.source,
  importance: assistantMemories.importance,
  expiresAt: assistantMemories.expiresAt,
  provenance: assistantMemories.provenance,
  createdAt: assistantMemories.createdAt,
  updatedAt: assistantMemories.updatedAt,
  lastUsedAt: assistantMemories.lastUsedAt,
};

// A memory that was written or read a month ago weighs half as much as a fresh one, all else equal.
const MEMORY_RECENCY_MS = 30 * 24 * 60 * 60 * 1000;

// `plainto_tsquery` wants every word; a memory that holds any of them should rank, by how many.
const anyWordOf = (about: string): SQL =>
  sql`regexp_replace(plainto_tsquery('english'::regconfig, assistant_memory_terms(${about}::text))::text, ' (&|<->|<[0-9]+>) ', ' | ', 'g')::tsquery`;

const ownerOf = (change: AssistantChange): string => {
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

/** Appends to the note in place: it is bookkeeping, so it keeps no versions. */
const noteRemovals = async (
  tx: Drizzle,
  userId: string,
  note: RemovalNote,
  removals: ReadonlyArray<Removal>,
): Promise<void> => {
  if (removals.length === 0) return;
  const where = and(
    eq(assistantDocs.userId, userId),
    eq(assistantDocs.namespace, note.namespace),
    eq(assistantDocs.key, note.key),
  );
  const [current] = await tx
    .select({ body: assistantDocs.body, version: assistantDocs.version })
    .from(assistantDocs)
    .where(where);
  // Only this function writes the note, so its body is always the array it wrote.
  const noted: ReadonlyArray<Removal> = current === undefined ? [] : JSON.parse(current.body);
  const body = JSON.stringify([...noted, ...removals].slice(-note.keep));
  const columns = {
    body,
    version: (current?.version ?? 0) + 1,
    provenance: "owner" as const,
    updatedAt: Math.max(...removals.map((removal) => removal.at)),
  };
  await tx
    .insert(assistantDocs)
    .values({ userId, namespace: note.namespace, key: note.key, ...columns })
    .onConflictDoUpdate({
      target: [assistantDocs.userId, assistantDocs.namespace, assistantDocs.key],
      set: columns,
    });
};

/** Applies one change inside the commit's transaction; true when it was a duplicate insert. */
const apply = async (tx: Drizzle, userId: string, change: AssistantChange): Promise<boolean> => {
  switch (change._tag) {
    case "EventInsert": {
      const inserted = await tx
        .insert(assistantEvents)
        .values({ userId, id: change.event.id, ...eventColumns(change.event) })
        .onConflictDoNothing()
        .returning({ id: assistantEvents.id });
      return inserted.length === 0;
    }
    case "EventUpdate": {
      const columns = eventColumns(change.event);
      await tx
        .insert(assistantEvents)
        .values({ userId, id: change.event.id, ...columns })
        .onConflictDoUpdate({ target: [assistantEvents.userId, assistantEvents.id], set: columns });
      return false;
    }
    case "MessagePut": {
      const columns = messageColumns(change.message);
      await tx
        .insert(assistantMessages)
        .values({ userId, id: change.message.id, ...columns })
        .onConflictDoUpdate({
          target: [assistantMessages.userId, assistantMessages.id],
          set: columns,
        });
      return false;
    }
    case "DocPut": {
      const { namespace, key, body, version, provenance, updatedAt } = change.doc;
      const columns = { body, version, provenance, updatedAt };
      await tx
        .insert(assistantDocs)
        .values({ userId, namespace, key, ...columns })
        .onConflictDoUpdate({
          target: [assistantDocs.userId, assistantDocs.namespace, assistantDocs.key],
          set: columns,
        });
      await tx.insert(assistantDocVersions).values({ userId, namespace, key, ...columns });
      return false;
    }
    case "DocDelete":
      await tx
        .delete(assistantDocs)
        .where(
          and(
            eq(assistantDocs.userId, userId),
            eq(assistantDocs.namespace, change.namespace),
            eq(assistantDocs.key, change.key),
          ),
        );
      return false;
    case "RunPut": {
      const { run } = change;
      await tx.insert(assistantRuns).values({
        userId,
        id: run.id,
        kind: run.kind,
        thread: run.thread,
        provenance: run.provenance,
        eventIds: JSON.stringify(run.eventIds),
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        status: run.status,
        error: run.error ?? null,
        inputTokens: run.usage.inputTokens,
        outputTokens: run.usage.outputTokens,
        toolCalls: JSON.stringify(run.toolCalls),
        messageIds: JSON.stringify(run.messageIds),
        summary: run.summary,
        model: run.model ?? null,
        private: run.private ?? null,
      });
      return false;
    }
    case "MemoryPut": {
      const columns = memoryColumns(change.memory);
      await tx
        .insert(assistantMemories)
        .values({ userId, id: change.memory.id, ...columns })
        .onConflictDoUpdate({
          target: [assistantMemories.userId, assistantMemories.id],
          set: columns,
        });
      return false;
    }
    case "MemoryDelete":
      await tx
        .delete(assistantMemories)
        .where(and(eq(assistantMemories.userId, userId), eq(assistantMemories.id, change.id)));
      return false;
    case "SeriesPut": {
      const { name, unit, description, source, provenance, createdAt, updatedAt } = change.series;
      const columns = { unit, description, source, provenance, updatedAt };
      await tx
        .insert(assistantSeries)
        .values({ userId, name, createdAt, ...columns })
        .onConflictDoUpdate({
          target: [assistantSeries.userId, assistantSeries.name],
          set: columns,
        });
      return false;
    }
    case "SeriesDelete":
      await tx
        .delete(assistantSeries)
        .where(and(eq(assistantSeries.userId, userId), eq(assistantSeries.name, change.name)));
      return false;
    case "FilePut": {
      const { path, content, size, provenance, updatedAt } = change.file;
      const columns = { content, size, provenance, updatedAt };
      await tx
        .insert(assistantFiles)
        .values({ userId, path, ...columns })
        .onConflictDoUpdate({ target: [assistantFiles.userId, assistantFiles.path], set: columns });
      return false;
    }
    case "FileDelete":
      await tx
        .delete(assistantFiles)
        .where(and(eq(assistantFiles.userId, userId), eq(assistantFiles.path, change.path)));
      return false;
    case "PointsPut": {
      if (change.points.length === 0) return false;
      for (const span of change.replacing ?? [])
        await tx
          .delete(assistantSeriesPoints)
          .where(
            and(
              eq(assistantSeriesPoints.userId, userId),
              eq(assistantSeriesPoints.series, change.series),
              gte(assistantSeriesPoints.at, span.from),
              lte(assistantSeriesPoints.at, span.to),
            ),
          );
      // One upsert may not touch a row twice: the last value given for a time wins.
      const byAt = new Map(change.points.map((point) => [point.at, point]));
      await tx
        .insert(assistantSeriesPoints)
        .values(
          [...byAt.values()].map((point) => ({
            userId,
            series: change.series,
            at: point.at,
            value: point.value,
            source: point.source ?? null,
          })),
        )
        .onConflictDoUpdate({
          target: [
            assistantSeriesPoints.userId,
            assistantSeriesPoints.series,
            assistantSeriesPoints.at,
          ],
          set: {
            value: sql`excluded.value`,
            source: sql`excluded.source`,
          },
        });
      const ofSeries = and(
        eq(assistantSeriesPoints.userId, userId),
        eq(assistantSeriesPoints.series, change.series),
      );
      const [cut] = await tx
        .select({ at: assistantSeriesPoints.at })
        .from(assistantSeriesPoints)
        .where(ofSeries)
        .orderBy(desc(assistantSeriesPoints.at))
        .offset(change.keep - 1)
        .limit(1);
      if (cut !== undefined)
        await tx
          .delete(assistantSeriesPoints)
          .where(and(ofSeries, lt(assistantSeriesPoints.at, cut.at)));
      return false;
    }
    case "MemoryTouch":
      if (change.ids.length === 0) return false;
      await tx
        .update(assistantMemories)
        .set({ lastUsedAt: change.at })
        .where(
          and(eq(assistantMemories.userId, userId), inArray(assistantMemories.id, [...change.ids])),
        );
      return false;
  }
};

const whereAll = (conditions: ReadonlyArray<SQL | undefined>): SQL | undefined =>
  and(...conditions.filter((condition) => condition !== undefined));

export const makeAssistantStore = (client: DbClient["Service"], userId: string) => {
  const docWhere = (namespace: string, key: string) =>
    and(
      eq(assistantDocs.userId, userId),
      eq(assistantDocs.namespace, namespace),
      eq(assistantDocs.key, key),
    );

  return {
    ...mcpServerOps(client, userId),
    /**
     * All changes or none, in order, in one transaction under the user's lock. An event insert whose
     * id exists is skipped and its id returned.
     */
    commit: (changes: ReadonlyArray<AssistantChange>): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        if (changes.length === 0) return [];
        const foreign = changes.find((change) => ownerOf(change) !== userId);
        if (foreign !== undefined)
          return yield* Effect.die(new Error("assistant: a change names another owner"));
        return yield* client.transaction(async (tx) => {
          const duplicates: string[] = [];
          for (const change of changes) {
            if ((await apply(tx, userId, change)) && change._tag === "EventInsert")
              duplicates.push(change.event.id);
          }
          return duplicates;
        });
      }),

    events: (query: AssistantEventQuery = {}): Effect.Effect<AssistantEvent[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantEvents)
            .where(
              whereAll([
                eq(assistantEvents.userId, userId),
                query.status === undefined ? undefined : eq(assistantEvents.status, query.status),
                query.kind === undefined ? undefined : eq(assistantEvents.kind, query.kind),
                query.thread === undefined ? undefined : eq(assistantEvents.thread, query.thread),
                query.dueBefore === undefined
                  ? undefined
                  : lte(assistantEvents.dueAt, query.dueBefore),
              ]),
            )
            .orderBy(asc(assistantEvents.seq)),
        ),
        (rows) => rows.map(toEvent),
      ),

    messages: (query: AssistantMessageQuery = {}): Effect.Effect<AssistantMessage[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantMessages)
            .where(
              whereAll([
                eq(assistantMessages.userId, userId),
                query.status === undefined ? undefined : eq(assistantMessages.status, query.status),
                query.thread === undefined ? undefined : eq(assistantMessages.thread, query.thread),
                query.dueBefore === undefined
                  ? undefined
                  : lte(assistantMessages.dueAt, query.dueBefore),
              ]),
            )
            .orderBy(asc(assistantMessages.seq)),
        ),
        (rows) => rows.map(toMessage),
      ),

    /** Newest first. */
    runs: (limit: number): Effect.Effect<AssistantRun[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantRuns)
            .where(eq(assistantRuns.userId, userId))
            .orderBy(desc(assistantRuns.seq))
            .limit(limit),
        ),
        (rows) => rows.map(toRun),
      ),

    doc: (namespace: string, key: string): Effect.Effect<AssistantDoc | undefined> =>
      Effect.map(
        client.query((db) => db.select().from(assistantDocs).where(docWhere(namespace, key))),
        (rows) => (rows[0] === undefined ? undefined : toDoc(rows[0])),
      ),

    docs: (namespace?: string): Effect.Effect<AssistantDoc[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantDocs)
            .where(
              whereAll([
                eq(assistantDocs.userId, userId),
                namespace === undefined ? undefined : eq(assistantDocs.namespace, namespace),
              ]),
            )
            .orderBy(asc(assistantDocs.seq)),
        ),
        (rows) => rows.map(toDoc),
      ),

    /** Oldest first, including versions of documents since deleted. */
    docHistory: (namespace: string, key: string): Effect.Effect<AssistantDoc[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantDocVersions)
            .where(
              and(
                eq(assistantDocVersions.userId, userId),
                eq(assistantDocVersions.namespace, namespace),
                eq(assistantDocVersions.key, key),
              ),
            )
            .orderBy(asc(assistantDocVersions.seq)),
        ),
        (rows) => rows.map(toDoc),
      ),

    /**
     * Without `about`: most important first, then most recently written. With it: full-text matches
     * of any of its words, ranked by match weighed with importance and recency.
     */
    memories: (query: AssistantMemoryQuery = {}): Effect.Effect<AssistantMemory[]> =>
      Effect.gen(function* () {
        const rankedAt = query.now ?? (yield* Clock.currentTimeMillis);
        const found = yield* client.query((db) => {
          const m = assistantMemories;
          const filtered = db
            .select(memorySelection)
            .from(m)
            .where(
              whereAll([
                eq(m.userId, userId),
                query.now === undefined
                  ? undefined
                  : or(isNull(m.expiresAt), gt(m.expiresAt, query.now)),
                query.source === undefined ? undefined : eq(m.source, query.source),
                query.durability === undefined
                  ? undefined
                  : query.durability === "permanent"
                    ? isNull(m.expiresAt)
                    : isNotNull(m.expiresAt),
                query.minImportance === undefined
                  ? undefined
                  : gte(m.importance, query.minImportance),
                query.about === undefined
                  ? undefined
                  : sql`${m.search} @@ ${anyWordOf(query.about)}`,
              ]),
            );
          const ordered =
            query.about === undefined
              ? filtered.orderBy(desc(m.importance), desc(m.updatedAt), asc(m.id))
              : filtered.orderBy(
                  sql`ts_rank(${m.search}, ${anyWordOf(query.about)}, 1)
                    * (0.5 + ${m.importance} / 5.0)
                    * (0.5 + 0.5 * exp(-greatest(0, ${rankedAt}::bigint - greatest(${m.updatedAt}, coalesce(${m.lastUsedAt}, 0)))::float8 / ${MEMORY_RECENCY_MS}))
                    desc`,
                  desc(m.importance),
                  desc(m.updatedAt),
                  asc(m.id),
                );
          return query.limit === undefined ? ordered : ordered.limit(query.limit);
        });
        return found.map(toMemory);
      }),

    /** The owner's own edit of one memory: written as theirs, so the assistant's tidying leaves it alone. */
    putOwnMemory: (memory: Omit<AssistantMemory, "owner" | "provenance">): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        await apply(tx, userId, {
          _tag: "MemoryPut",
          memory: { ...memory, owner: userId, provenance: "owner" },
        });
      }),

    /**
     * Forgets one memory, or every one without an id, noting each in `note` when given. `ending`
     * are the wake-ups that served them, written ended in the same transaction and noted too.
     */
    deleteMemories: (
      id?: string,
      note?: RemovalNote,
      ending: ReadonlyArray<{ readonly event: AssistantEvent; readonly task: string }> = [],
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* client.transaction(async (tx) => {
          const deleted = await tx
            .delete(assistantMemories)
            .where(
              whereAll([
                eq(assistantMemories.userId, userId),
                id === undefined ? undefined : eq(assistantMemories.id, id),
              ]),
            )
            .returning({ id: assistantMemories.id, text: assistantMemories.text });
          for (const { event } of ending)
            await apply(tx, userId, { _tag: "EventUpdate", event: { ...event, owner: userId } });
          if (note === undefined) return;
          await noteRemovals(tx, userId, note, [
            ...deleted.map((memory) => ({ at, text: memory.text, memory: memory.id })),
            ...ending.map(({ event, task }) => ({
              at,
              text: event.text ?? "",
              task,
              change: "ended" as const,
            })),
          ]);
        });
      }),

    /** The owner's change to their wake-ups, noted in `note` in the same transaction. */
    putOwnEvents: (
      events: ReadonlyArray<AssistantEvent>,
      note: RemovalNote,
      noted: ReadonlyArray<Removal>,
    ): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        for (const event of events)
          await apply(tx, userId, { _tag: "EventUpdate", event: { ...event, owner: userId } });
        await noteRemovals(tx, userId, note, noted);
      }),

    /**
     * The owner's own text for a document, as its next version; empty text deletes it, noted in
     * `note` when given.
     */
    putOwnDoc: (
      namespace: string,
      key: string,
      body: string,
      note?: RemovalNote,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const updatedAt = yield* Clock.currentTimeMillis;
        yield* client.transaction(async (tx) => {
          if (body === "") {
            const removed = await tx
              .delete(assistantDocs)
              .where(
                and(
                  eq(assistantDocs.userId, userId),
                  eq(assistantDocs.namespace, namespace),
                  eq(assistantDocs.key, key),
                ),
              )
              .returning({ body: assistantDocs.body });
            if (note !== undefined)
              await noteRemovals(
                tx,
                userId,
                note,
                removed.map((doc) => ({ at: updatedAt, text: doc.body, doc: namespace, key })),
              );
            return;
          }
          const [latest] = await tx
            .select({ version: sql<number>`max(${assistantDocVersions.version})` })
            .from(assistantDocVersions)
            .where(
              and(
                eq(assistantDocVersions.userId, userId),
                eq(assistantDocVersions.namespace, namespace),
                eq(assistantDocVersions.key, key),
              ),
            );
          const version = Number(latest?.version ?? 0) + 1;
          await apply(tx, userId, {
            _tag: "DocPut",
            doc: { owner: userId, namespace, key, body, version, provenance: "owner", updatedAt },
          });
        });
      }),

    /**
     * Erases the private exchanges that are settled: the owner's private letters no run will take
     * again, and the private messages no longer on their way.
     */
    erasePrivate: (): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        await tx
          .delete(assistantEvents)
          .where(
            and(
              eq(assistantEvents.userId, userId),
              eq(assistantEvents.private, true),
              inArray(assistantEvents.status, ["done", "dead", "cancelled"]),
            ),
          );
        await tx
          .delete(assistantMessages)
          .where(
            and(
              eq(assistantMessages.userId, userId),
              eq(assistantMessages.private, true),
              inArray(assistantMessages.status, ["sent", "failed", "unknown", "dropped"]),
            ),
          );
      }),

    /** Forgets the assistant's whole store, its channels and servers; settings and keys stay. */
    deleteAll: (): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        for (const table of [
          assistantChannels,
          assistantMcpServers,
          assistantFiles,
          assistantEvents,
          assistantMessages,
          assistantRuns,
          assistantDocs,
          assistantDocVersions,
          assistantMemories,
          assistantSeriesPoints,
          assistantSeries,
        ]) {
          await tx.delete(table).where(eq(table.userId, userId));
        }
      }),

    /** Every series with its point count and its first and last points, by name. */
    series: (): Effect.Effect<AssistantSeriesSummary[]> =>
      Effect.gen(function* () {
        const [defined, stats] = yield* Effect.all([
          client.query((db) =>
            db
              .select()
              .from(assistantSeries)
              .where(eq(assistantSeries.userId, userId))
              .orderBy(asc(assistantSeries.name)),
          ),
          client.query((db) =>
            db
              .select({
                series: assistantSeriesPoints.series,
                count: sql<number>`count(*)`,
                firstAt: sql<number>`min(${assistantSeriesPoints.at})`,
                lastAt: sql<number>`max(${assistantSeriesPoints.at})`,
              })
              .from(assistantSeriesPoints)
              .where(eq(assistantSeriesPoints.userId, userId))
              .groupBy(assistantSeriesPoints.series),
          ),
        ]);
        const ends = stats.flatMap((row) => [Number(row.firstAt), Number(row.lastAt)]);
        const endPoints =
          ends.length === 0
            ? []
            : yield* client.query((db) =>
                db
                  .select()
                  .from(assistantSeriesPoints)
                  .where(
                    and(
                      eq(assistantSeriesPoints.userId, userId),
                      inArray(assistantSeriesPoints.at, ends),
                    ),
                  ),
              );
        const pointAt = (series: string, at: number) => {
          const row = endPoints.find((point) => point.series === series && point.at === at);
          return row === undefined ? undefined : toPoint(row);
        };
        return defined.map((row) => {
          const stat = stats.find((candidate) => candidate.series === row.name);
          return {
            owner: row.userId,
            name: row.name,
            unit: row.unit,
            description: row.description,
            source: row.source,
            provenance: row.provenance as AssistantProvenance,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            points: Number(stat?.count ?? 0),
            first: stat === undefined ? undefined : pointAt(row.name, Number(stat.firstAt)),
            last: stat === undefined ? undefined : pointAt(row.name, Number(stat.lastAt)),
          };
        });
      }),

    /** One series' points, oldest first. */
    points: (
      series: string,
      query: AssistantPointQuery = {},
    ): Effect.Effect<AssistantSeriesPoint[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantSeriesPoints)
            .where(
              whereAll([
                eq(assistantSeriesPoints.userId, userId),
                eq(assistantSeriesPoints.series, series),
                query.from === undefined ? undefined : gte(assistantSeriesPoints.at, query.from),
                query.to === undefined ? undefined : lte(assistantSeriesPoints.at, query.to),
              ]),
            )
            .orderBy(desc(assistantSeriesPoints.at))
            .limit(query.last ?? Number.MAX_SAFE_INTEGER),
        ),
        (rows) => rows.map(toPoint).toReversed(),
      ),

    /** Every file without its content, by path. */
    files: (): Effect.Effect<AssistantFileInfo[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select({
              path: assistantFiles.path,
              size: assistantFiles.size,
              provenance: assistantFiles.provenance,
              updatedAt: assistantFiles.updatedAt,
            })
            .from(assistantFiles)
            .where(eq(assistantFiles.userId, userId))
            .orderBy(asc(assistantFiles.path)),
        ),
        (rows) =>
          rows.map((row) => ({
            owner: userId,
            ...row,
            provenance: row.provenance as AssistantProvenance,
          })),
      ),

    file: (path: string): Effect.Effect<AssistantFile | undefined> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantFiles)
            .where(and(eq(assistantFiles.userId, userId), eq(assistantFiles.path, path))),
        ),
        (rows) => {
          const row = rows[0];
          if (row === undefined) return undefined;
          const { userId: owner, ...rest } = row;
          return { owner, ...rest, provenance: rest.provenance as AssistantProvenance };
        },
      ),

    /** The owner deletes a file, noted in `note` for the next run. */
    deleteOwnFile: (path: string, note: RemovalNote): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        return yield* client.transaction(async (tx) => {
          const removed = await tx
            .delete(assistantFiles)
            .where(and(eq(assistantFiles.userId, userId), eq(assistantFiles.path, path)))
            .returning({ path: assistantFiles.path });
          await noteRemovals(
            tx,
            userId,
            note,
            removed.map((file) => ({ at, text: file.path, file: file.path })),
          );
          return removed.length > 0;
        });
      }),

    /** The owner deletes a series and its points, noted in `note` for the next run. */
    deleteOwnSeries: (name: string, note: RemovalNote): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        return yield* client.transaction(async (tx) => {
          const removed = await tx
            .delete(assistantSeries)
            .where(and(eq(assistantSeries.userId, userId), eq(assistantSeries.name, name)))
            .returning({ description: assistantSeries.description });
          await noteRemovals(
            tx,
            userId,
            note,
            removed.map((series) => ({ at, text: series.description, series: name })),
          );
          return removed.length > 0;
        });
      }),

    settings: (): Effect.Effect<AssistantSettingsView> =>
      Effect.map(
        client.query((db) =>
          db
            .select({
              defaultModel: assistantSettings.defaultModel,
              timeZone: assistantSettings.timeZone,
              currency: assistantSettings.currency,
              name: assistantSettings.name,
              choreModel: assistantSettings.choreModel,
            })
            .from(assistantSettings)
            .where(eq(assistantSettings.userId, userId)),
        ),
        (rows) => rows[0] ?? NO_SETTINGS,
      ),

    /** Overwrites only the given fields; `null` clears one. */
    updateSettings: (patch: AssistantSettingsPatch): Effect.Effect<void> =>
      Effect.gen(function* () {
        const updatedAt = Date.now();
        const set = { ...patch, updatedAt };
        yield* client.query((db) =>
          db
            .insert(assistantSettings)
            .values({ ...NO_SETTINGS, ...patch, userId, updatedAt })
            .onConflictDoUpdate({ target: assistantSettings.userId, set }),
        );
      }),

    /** By provider name. */
    keys: (): Effect.Effect<ModelKeyRow[]> =>
      client.query((db) =>
        db
          .select({
            provider: modelKeys.provider,
            sealedKey: modelKeys.sealedKey,
            last4: modelKeys.last4,
            updatedAt: modelKeys.updatedAt,
            checkedAt: modelKeys.checkedAt,
            checkOk: modelKeys.checkOk,
            checkDetail: modelKeys.checkDetail,
          })
          .from(modelKeys)
          .where(eq(modelKeys.userId, userId))
          .orderBy(asc(modelKeys.provider)),
      ),

    putKey: (key: ModelKeyInput): Effect.Effect<void> =>
      Effect.gen(function* () {
        const row = { ...key, updatedAt: Date.now() };
        yield* client.query((db) =>
          db
            .insert(modelKeys)
            .values({ ...row, userId })
            .onConflictDoUpdate({ target: [modelKeys.userId, modelKeys.provider], set: row }),
        );
      }),

    removeKey: (provider: string): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db
            .delete(modelKeys)
            .where(and(eq(modelKeys.userId, userId), eq(modelKeys.provider, provider))),
        ),
      ),

    /** The owner's own account address, the only one the assistant may write to. */
    accountEmail: (): Effect.Effect<string | undefined> =>
      Effect.map(
        client.query((db) =>
          db.select({ email: user.email }).from(user).where(eq(user.id, userId)),
        ),
        (rows) => rows[0]?.email,
      ),

    /** By kind. */
    channels: (): Effect.Effect<AssistantChannelRow[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select()
            .from(assistantChannels)
            .where(eq(assistantChannels.userId, userId))
            .orderBy(asc(assistantChannels.kind)),
        ),
        (rows) => rows.map(({ userId: _owner, ...row }) => row),
      ),

    /**
     * Writes the given fields of one channel, creating it when new. The first channel linked becomes
     * the default, so a default exists whenever any channel is linked.
     */
    putChannel: (channel: AssistantChannelInput): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        const now = Date.now();
        await tx
          .insert(assistantChannels)
          .values({ ...channel, userId, createdAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: [assistantChannels.userId, assistantChannels.kind],
            set: { ...channel, updatedAt: now },
          });
        await ensureDefaultChannel(tx, userId);
      }),

    /** Makes a linked channel the default; one that is not linked is refused with false. */
    setDefaultChannel: (kind: string): Effect.Effect<boolean> =>
      client.transaction(async (tx) => {
        const [row] = await tx
          .select({ linkedAt: assistantChannels.linkedAt })
          .from(assistantChannels)
          .where(and(eq(assistantChannels.userId, userId), eq(assistantChannels.kind, kind)));
        if (row?.linkedAt == null) return false;
        await tx
          .update(assistantChannels)
          .set({ isDefault: false })
          .where(eq(assistantChannels.userId, userId));
        await tx
          .update(assistantChannels)
          .set({ isDefault: true })
          .where(and(eq(assistantChannels.userId, userId), eq(assistantChannels.kind, kind)));
        return true;
      }),

    removeChannel: (kind: string): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        await tx
          .delete(assistantChannels)
          .where(and(eq(assistantChannels.userId, userId), eq(assistantChannels.kind, kind)));
        await ensureDefaultChannel(tx, userId);
      }),
  };
};

/** When no linked channel is the default, the first linked one by kind becomes it. */
// MCP servers live beside the channels: both reach outside on the owner's behalf.
const mcpServerOps = (client: DbClient["Service"], userId: string) => ({
  /** By name. */
  mcpServers: (): Effect.Effect<AssistantMcpServerRow[]> =>
    Effect.map(
      client.query((db) =>
        db
          .select()
          .from(assistantMcpServers)
          .where(eq(assistantMcpServers.userId, userId))
          .orderBy(asc(assistantMcpServers.name)),
      ),
      (rows) => rows.map(({ userId: _owner, ...row }) => row),
    ),

  /** Writes the given fields of one server, creating it when new; a new one needs its `url`. */
  putMcpServer: (server: AssistantMcpServerInput): Effect.Effect<void> =>
    Effect.gen(function* () {
      const updatedAt = yield* Clock.currentTimeMillis;
      const { name, ...fields } = server;
      yield* client.query((db) =>
        db
          .insert(assistantMcpServers)
          .values({ url: "", ...fields, name, userId, createdAt: updatedAt, updatedAt })
          .onConflictDoUpdate({
            target: [assistantMcpServers.userId, assistantMcpServers.name],
            set: { ...fields, updatedAt },
          }),
      );
    }),

  removeMcpServer: (name: string): Effect.Effect<boolean> =>
    Effect.map(
      client.query((db) =>
        db
          .delete(assistantMcpServers)
          .where(and(eq(assistantMcpServers.userId, userId), eq(assistantMcpServers.name, name)))
          .returning({ name: assistantMcpServers.name }),
      ),
      (rows) => rows.length > 0,
    ),
});

const ensureDefaultChannel = async (tx: Drizzle, userId: string): Promise<void> => {
  const rows = await tx
    .select({
      kind: assistantChannels.kind,
      linkedAt: assistantChannels.linkedAt,
      isDefault: assistantChannels.isDefault,
    })
    .from(assistantChannels)
    .where(eq(assistantChannels.userId, userId))
    .orderBy(asc(assistantChannels.kind));
  const linked = rows.filter((row) => row.linkedAt !== null);
  if (linked.some((row) => row.isDefault)) return;
  await tx
    .update(assistantChannels)
    .set({ isDefault: false })
    .where(eq(assistantChannels.userId, userId));
  const first = linked[0];
  if (first === undefined) return;
  await tx
    .update(assistantChannels)
    .set({ isDefault: true })
    .where(and(eq(assistantChannels.userId, userId), eq(assistantChannels.kind, first.kind)));
};

export const makeGlobalAssistantStore = (client: DbClient["Service"]) => ({
  /**
   * Whose channel an inbound call names, and the hash its secret must match. Unscoped because the
   * caller (a chat service) is not signed in: the path names the channel, the secret proves it.
   */
  channelByHook: (
    hookId: string,
  ): Effect.Effect<{ readonly userId: string; readonly hookSecretHash: string } | undefined> =>
    Effect.map(
      client.query((db) =>
        db
          .select({
            userId: assistantChannels.userId,
            hookSecretHash: assistantChannels.hookSecretHash,
          })
          .from(assistantChannels)
          .where(eq(assistantChannels.hookId, hookId)),
      ),
      (rows) => {
        const row = rows[0];
        return row?.hookSecretHash == null
          ? undefined
          : { userId: row.userId, hookSecretHash: row.hookSecretHash };
      },
    ),

  /**
   * The users whose assistant may run: a default model and at least one key. Unscoped because the
   * process ticks every such assistant, as the scheduler enumerates every user with accounts.
   */
  owners: (): Effect.Effect<string[]> =>
    Effect.map(
      client.query((db) =>
        db
          .select({ userId: assistantSettings.userId })
          .from(assistantSettings)
          .where(
            and(
              isNotNull(assistantSettings.defaultModel),
              exists(
                db
                  .select({ provider: modelKeys.provider })
                  .from(modelKeys)
                  .where(eq(modelKeys.userId, assistantSettings.userId)),
              ),
            ),
          )
          .orderBy(asc(assistantSettings.userId)),
      ),
      (rows) => rows.map((row) => row.userId),
    ),
});
