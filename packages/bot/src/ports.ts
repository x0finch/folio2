import { Context, Data, type Effect } from "effect";
import type {
  BotDoc,
  BotEvent,
  BotFile,
  BotFileInfo,
  BotMemory,
  BotMessage,
  Change,
  EventStatus,
  Limits,
  MemorySource,
  MessageStatus,
  Provenance,
  RunRecord,
  Section,
  SeriesPoint,
  SeriesSummary,
  Usage,
} from "./types";

export class StoreError extends Data.TaggedError("bot/StoreError")<{
  readonly op: string;
  readonly detail: string;
}> {
  override get message() {
    return `bot store ${this.op} failed: ${this.detail}`;
  }
}

/**
 * How a run failed, as the kernel must tell them apart: `retryable` is tried again with backoff,
 * `fatal` kills this event only, `budget` means no run can succeed (rejected key, no quota) and
 * pauses the bot.
 */
export type BrainFailure = "retryable" | "fatal" | "budget";

export class BrainError extends Data.TaggedError("bot/BrainError")<{
  readonly failure: BrainFailure;
  readonly detail: string;
  /** What the failed run had already spent; a budget must count it. */
  readonly usage?: Usage | undefined;
}> {
  override get message() {
    return `brain ${this.failure}: ${this.detail}`;
  }
}

/** A tool's failure is returned to the brain as a result, never thrown through the run. */
export class ToolError extends Data.TaggedError("bot/ToolError")<{ readonly reason: string }> {
  override get message() {
    return this.reason;
  }
}

export class InboxFull extends Data.TaggedError("bot/InboxFull")<{ readonly owner: string }> {
  override get message() {
    return `inbox full for ${this.owner}`;
  }
}

export interface BotTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. */
  readonly parameters: unknown;
  /**
   * Whether a run started by outside data may use it. Open unless the tool closes itself with
   * `false`; under `Policy.outsideTools: "closed"` only `true` opens it.
   */
  readonly outside?: boolean | undefined;
  /**
   * Dropped from a run unless a capability wraps it into a request to the owner. `unless-revoked`
   * lets that capability proceed without an answer when the owner asked for the action themself.
   */
  readonly needsApproval?: boolean | "unless-revoked" | undefined;
  /**
   * What a request to run it does, as the owner reads it: a phrase that completes "I would like to"
   * and "I will", e.g. "set your goals to: …". Absent, the owner sees the tool's name and arguments.
   */
  readonly requestText?: ((args: unknown) => string) | undefined;
  /**
   * A capability a model provider may run itself. A brain that can serves the tool natively and
   * reports each call through `execute` with `{ native: true, ...what it found }`, so the kernel
   * counts and records it like any other; `only` drops the tool where it cannot.
   */
  readonly native?: NativeTool | undefined;
  readonly execute: (args: unknown) => Effect.Effect<unknown, ToolError | StoreError>;
}

export interface NativeTool {
  readonly kind: "web_search";
  /** Calls the provider may make in one run. */
  readonly maxUses: number;
  readonly only?: boolean | undefined;
}

/** Which of the owner's models a brain call runs on: the main one, or the cheaper one for chores. */
export type BrainRole = "main" | "chore";

export interface ChoreInput {
  readonly owner: string;
  readonly runId: string;
  /** What to do with `text`, e.g. what to keep of a page. */
  readonly instruction: string;
  readonly text: string;
  readonly maxOutputTokens: number;
}

export interface ChoreResult {
  readonly text: string;
  readonly usage: Usage;
  /** The model that did it. */
  readonly model: string;
}

export interface Trigger {
  readonly kind: string;
  readonly thread: string;
  readonly provenance: Provenance;
  /** A private-mode run: it neither reads nor keeps memories. */
  readonly private: boolean;
  readonly events: ReadonlyArray<BotEvent>;
  /** How long past its due time the oldest event is; a bot that was down knows it is late. */
  readonly lateByMs: number;
  readonly instruction: string;
}

export type BrainPart =
  | { readonly type: "text-delta"; readonly delta: string }
  | { readonly type: "tool-call"; readonly name: string }
  | { readonly type: "tool-result"; readonly name: string; readonly ok: boolean };

export interface BrainInput {
  readonly owner: string;
  readonly runId: string;
  readonly picture: ReadonlyArray<Section>;
  readonly trigger: Trigger;
  readonly tools: ReadonlyArray<BotTool>;
  readonly limits: Limits;
  /** What the owner picked for this conversation; absent means the brain's default. */
  readonly model?: string | undefined;
  /** `chore`: the owner's chore model when they set one, else the default. A pick wins over both. */
  readonly role?: BrainRole | undefined;
  readonly emit: (part: BrainPart) => Effect.Effect<void>;
}

export interface BrainResult {
  readonly text?: string | undefined;
  readonly usage: Usage;
  /**
   * What the bot leaves for its later self before it sleeps: what it looked at, what it made of
   * it, what it told its owner. Required, because the next run knows this one only through it.
   */
  readonly summary: string;
  /** The model that actually answered, which may not be the one asked for. */
  readonly model?: string | undefined;
}

/** The model and tool loop. The only place a model library is allowed to live. */
export class Brain extends Context.Service<
  Brain,
  {
    readonly run: (input: BrainInput) => Effect.Effect<BrainResult, BrainError>;
    /**
     * One tool-free call on the owner's chore model; `undefined` when they set none, so a chore is
     * skipped rather than spent on the main model. Absent on a brain with no such model.
     */
    readonly chore?:
      | ((input: ChoreInput) => Effect.Effect<ChoreResult | undefined, BrainError>)
      | undefined;
  }
>()("bot/Brain") {}

export interface EventQuery {
  readonly status?: EventStatus | undefined;
  readonly kind?: string | undefined;
  readonly thread?: string | undefined;
  readonly dueBefore?: number | undefined;
}

export interface MessageQuery {
  readonly status?: MessageStatus | undefined;
  readonly thread?: string | undefined;
  readonly dueBefore?: number | undefined;
}

export interface MemoryQuery {
  /** Memories expired at or before this moment are left out; absent keeps them. */
  readonly now?: number | undefined;
  /**
   * Only the memories that match these words, best match first. How a match is scored is the
   * store's (lexical, or by embedding), weighed with importance and recency.
   */
  readonly about?: string | undefined;
  readonly source?: MemorySource | undefined;
  readonly durability?: "permanent" | "temporary" | undefined;
  readonly minImportance?: number | undefined;
  readonly limit?: number | undefined;
}

export interface PointQuery {
  /** Points at or after this time. */
  readonly from?: number | undefined;
  /** Points at or before this time. */
  readonly to?: number | undefined;
  /** Only the newest this many of what matches. */
  readonly last?: number | undefined;
}

export class BotStore extends Context.Service<
  BotStore,
  {
    /**
     * Applies all changes or none. An `EventInsert` whose id exists is skipped, not an error;
     * the skipped ids are returned so the caller can tell a duplicate delivery.
     */
    readonly commit: (
      changes: ReadonlyArray<Change>,
    ) => Effect.Effect<ReadonlyArray<string>, StoreError>;
    readonly events: (
      owner: string,
      query?: EventQuery,
    ) => Effect.Effect<ReadonlyArray<BotEvent>, StoreError>;
    readonly messages: (
      owner: string,
      query?: MessageQuery,
    ) => Effect.Effect<ReadonlyArray<BotMessage>, StoreError>;
    /** Newest first. */
    readonly runs: (
      owner: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<RunRecord>, StoreError>;
    readonly doc: (
      owner: string,
      namespace: string,
      key: string,
    ) => Effect.Effect<BotDoc | undefined, StoreError>;
    readonly docs: (
      owner: string,
      namespace?: string,
    ) => Effect.Effect<ReadonlyArray<BotDoc>, StoreError>;
    /** Every version of a document, oldest first, including deleted ones' last bodies. */
    readonly docHistory: (
      owner: string,
      namespace: string,
      key: string,
    ) => Effect.Effect<ReadonlyArray<BotDoc>, StoreError>;
    /** Without `about`: most important first, then most recently written. */
    readonly memories: (
      owner: string,
      query?: MemoryQuery,
    ) => Effect.Effect<ReadonlyArray<BotMemory>, StoreError>;
    /** Every file the bot keeps, by path, without content. */
    readonly files: (owner: string) => Effect.Effect<ReadonlyArray<BotFileInfo>, StoreError>;
    readonly file: (owner: string, path: string) => Effect.Effect<BotFile | undefined, StoreError>;
    /** Every series the bot keeps, by name, with its point count and first and last points. */
    readonly series: (owner: string) => Effect.Effect<ReadonlyArray<SeriesSummary>, StoreError>;
    /** One series' points, oldest first. */
    readonly points: (
      owner: string,
      series: string,
      query?: PointQuery,
    ) => Effect.Effect<ReadonlyArray<SeriesPoint>, StoreError>;
    readonly owners: Effect.Effect<ReadonlyArray<string>, StoreError>;
    readonly deleteOwner: (owner: string) => Effect.Effect<void, StoreError>;
  }
>()("bot/BotStore") {}

/** `unknown` means the send may or may not have happened; the kernel never replays it. */
export type SendResult = "delivered" | "retryable" | "fatal" | "unknown";

/** A result with the destination's own words for it, kept on a failed message for owner and bot. */
export interface SendReport {
  readonly result: SendResult;
  readonly reason: string;
}

export class Transport extends Context.Service<
  Transport,
  { readonly send: (message: BotMessage) => Effect.Effect<SendResult | SendReport> }
>()("bot/Transport") {}
