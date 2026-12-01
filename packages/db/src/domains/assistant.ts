import { and, asc, desc, eq, exists, isNotNull, lte, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import type { Drizzle } from "../connect";
import {
  assistantDocs,
  assistantDocVersions,
  assistantEvents,
  assistantMessages,
  assistantRuns,
  assistantSettings,
  modelKeys,
} from "../schema";

// The assistant's store, row for row the shapes of `@folio/bot`'s `BotStore` (declared here so db
// depends on no bot package), plus its settings and the owner's model keys. `owner` on a row is
// always the current user: it is read back from `CurrentUser`, and a change naming anyone else is
// refused before anything is written.

export type AssistantProvenance = "owner" | "self" | "outside";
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
  readonly toolCalls: ReadonlyArray<{ readonly name: string; readonly ok: boolean }>;
  readonly messageIds: ReadonlyArray<string>;
  readonly summary: string;
  readonly model?: string | undefined;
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
  | { readonly _tag: "RunPut"; readonly run: AssistantRun };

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
}

export interface AssistantSettingsPatch {
  readonly defaultModel?: string | null;
  readonly timeZone?: string | null;
  readonly currency?: string | null;
}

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

const NO_SETTINGS: AssistantSettingsView = { defaultModel: null, timeZone: null, currency: null };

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
      return change.owner;
    case "RunPut":
      return change.run.owner;
  }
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
      });
      return false;
    }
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

    /** Forgets the assistant's whole store; settings and keys stay. */
    deleteAll: (): Effect.Effect<void> =>
      client.transaction(async (tx) => {
        for (const table of [
          assistantEvents,
          assistantMessages,
          assistantRuns,
          assistantDocs,
          assistantDocVersions,
        ]) {
          await tx.delete(table).where(eq(table.userId, userId));
        }
      }),

    settings: (): Effect.Effect<AssistantSettingsView> =>
      Effect.map(
        client.query((db) =>
          db
            .select({
              defaultModel: assistantSettings.defaultModel,
              timeZone: assistantSettings.timeZone,
              currency: assistantSettings.currency,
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
  };
};

export const makeGlobalAssistantStore = (client: DbClient["Service"]) => ({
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
