import type { Effect } from "effect";
import type {
  BotTool,
  BrainResult,
  BrainRole,
  ChoreResult,
  EventQuery,
  MemoryQuery,
  MessageQuery,
  PointQuery,
  StoreError,
  Trigger,
} from "./ports";
import type {
  BotDoc,
  BotEvent,
  BotFile,
  BotFileInfo,
  BotMemory,
  BotMessage,
  Change,
  Limits,
  MemorySource,
  PointSpan,
  Provenance,
  RunRecord,
  Section,
  SeriesPoint,
  SeriesSummary,
} from "./types";

/** What a capability can see of one bot at one moment. */
export interface BotContext {
  readonly owner: string;
  readonly now: number;
  readonly doc: (namespace: string, key: string) => Effect.Effect<BotDoc | undefined, StoreError>;
  readonly docs: (namespace: string) => Effect.Effect<ReadonlyArray<BotDoc>, StoreError>;
  readonly docHistory: (
    namespace: string,
    key: string,
  ) => Effect.Effect<ReadonlyArray<BotDoc>, StoreError>;
  readonly events: (query?: EventQuery) => Effect.Effect<ReadonlyArray<BotEvent>, StoreError>;
  readonly messages: (query?: MessageQuery) => Effect.Effect<ReadonlyArray<BotMessage>, StoreError>;
  readonly runs: (limit: number) => Effect.Effect<ReadonlyArray<RunRecord>, StoreError>;
  /** As `BotStore.memories`, at this moment: expired memories are left out unless asked for. */
  readonly memories: (
    query?: ContextMemoryQuery,
  ) => Effect.Effect<ReadonlyArray<BotMemory>, StoreError>;
  readonly series: () => Effect.Effect<ReadonlyArray<SeriesSummary>, StoreError>;
  /** The bot's files by path, without content. */
  readonly files: () => Effect.Effect<ReadonlyArray<BotFileInfo>, StoreError>;
  readonly file: (path: string) => Effect.Effect<BotFile | undefined, StoreError>;
  readonly points: (
    series: string,
    query?: PointQuery,
  ) => Effect.Effect<ReadonlyArray<SeriesPoint>, StoreError>;
}

export type ContextMemoryQuery = Omit<MemoryQuery, "now"> & {
  readonly includeExpired?: boolean | undefined;
};

export interface NewMemory {
  /** An existing id rewrites that memory; absent makes a new one. */
  readonly id?: string | undefined;
  readonly text: string;
  readonly source: MemorySource;
  readonly importance: number;
  readonly expiresAt?: number | undefined;
  readonly provenance?: Provenance | undefined;
}

export interface NewEvent {
  readonly id?: string | undefined;
  readonly kind: string;
  readonly dueAt: number;
  readonly thread?: string | undefined;
  readonly text?: string | undefined;
  readonly payload?: unknown;
  readonly provenance?: Provenance | undefined;
  /** Defaults to the run's own privacy; `false` for system bookkeeping that carries nothing said. */
  readonly private?: boolean | undefined;
}

export interface NewMessage {
  readonly text: string;
  readonly to?: string | undefined;
  readonly thread?: string | undefined;
  readonly reply?: boolean | undefined;
  readonly system?: boolean | undefined;
  readonly urgent?: boolean | undefined;
  readonly provenance?: Provenance | undefined;
}

/**
 * A run's pending writes. Reads see them, so a tool can read back what an earlier tool wrote,
 * but nothing reaches the store until the run succeeds: a failed run leaves no trace to repeat.
 * Whatever is written here is the bot's own (`self`) unless the run was started by outside data:
 * then its documents and messages are `outside`, and so are its events when
 * `Policy.outsideTools` is `closed`. Only a write the owner made directly names `owner`.
 */
export interface Draft {
  readonly changes: () => ReadonlyArray<Change>;
  readonly add: (change: Change) => void;
  readonly putDoc: (
    namespace: string,
    key: string,
    body: string,
    provenance?: Provenance,
  ) => Effect.Effect<BotDoc, StoreError>;
  readonly deleteDoc: (namespace: string, key: string) => void;
  readonly insertEvent: (event: NewEvent) => BotEvent;
  readonly updateEvent: (event: BotEvent) => void;
  readonly send: (message: NewMessage) => BotMessage;
  /** A rewrite keeps the memory's creation time and last use. */
  readonly putMemory: (memory: NewMemory) => Effect.Effect<BotMemory, StoreError>;
  /** Puts back a memory exactly as it was, as an undo does. */
  readonly restoreMemory: (memory: BotMemory) => void;
  readonly deleteMemory: (id: string) => void;
  readonly touchMemories: (ids: ReadonlyArray<string>) => void;
  readonly putSeries: (series: NewSeries) => Effect.Effect<SeriesSummary, StoreError>;
  readonly deleteSeries: (name: string) => void;
  /** Adds points to a series, first removing those within `replacing`; only its newest `keep` are kept. */
  readonly putPoints: (
    series: string,
    points: ReadonlyArray<SeriesPoint>,
    keep: number,
    replacing?: ReadonlyArray<PointSpan>,
  ) => void;
  readonly putFile: (path: string, content: string) => BotFile;
  readonly deleteFile: (path: string) => void;
}

export interface NewSeries {
  readonly name: string;
  readonly unit: string;
  readonly description: string;
  readonly source: string;
}

export interface RunContext extends BotContext {
  readonly runId: string;
  readonly trigger: Trigger;
  readonly draft: Draft;
  /** Every tool of this run, before the outside and approval filters. */
  readonly allTools: () => ReadonlyArray<BotTool>;
  /**
   * Hands `text` to the owner's chore model with `instruction`; `undefined` when they set none or
   * it failed, so the caller goes on without it. Its tokens count toward the run.
   */
  readonly chore: (request: ChoreRequest) => Effect.Effect<ChoreResult | undefined>;
}

export interface ChoreRequest {
  readonly instruction: string;
  readonly text: string;
  readonly maxOutputTokens?: number | undefined;
}

export type Admission =
  | { readonly _tag: "Run" }
  | { readonly _tag: "Defer"; readonly until: number }
  | { readonly _tag: "Drop"; readonly reason: string; readonly reply?: string | undefined };

export type SendDecision =
  | { readonly _tag: "Send" }
  | { readonly _tag: "Defer"; readonly until: number }
  | { readonly _tag: "Drop"; readonly reason: string };

export type Handling =
  | { readonly _tag: "Skip"; readonly summary?: string | undefined }
  | {
      readonly _tag: "Run";
      readonly instruction: string;
      readonly sections?: ReadonlyArray<Section> | undefined;
      /**
       * `own` starts the run from `sections` alone, without the timeline or any capability's
       * recall: for a run that must not see what the ordinary picture carries.
       */
      readonly picture?: "default" | "own" | undefined;
      /** `chore` runs on the owner's chore model when they set one. */
      readonly role?: BrainRole | undefined;
      /** `none` runs the brain with no tools at all. */
      readonly tools?: "default" | "none" | undefined;
      readonly limits?: Partial<Limits> | undefined;
      /** Never deliver the brain's text, whatever the trigger. */
      readonly silent?: boolean | undefined;
      /** The instruction already says how late each event is; the kernel adds no note of its own. */
      readonly lateness?: "stated" | undefined;
      /**
       * Send the brain's final text to the owner as an unprompted message even though the trigger
       * is not an owner message. `silent` wins.
       */
      readonly deliver?: boolean | undefined;
      /** With `deliver`: the channel the final text goes to instead of where the trigger came from. */
      readonly deliverTo?: string | undefined;
      /**
       * With `deliver`: the text is what the owner asked for (a report they set up), so it goes as
       * an answer, not as an unprompted message held for quiet hours and counted against the cap.
       */
      readonly requested?: boolean | undefined;
      readonly onResult?:
        | ((result: BrainResult, ctx: RunContext) => Effect.Effect<void, StoreError>)
        | undefined;
    };

/**
 * The one way to extend a bot. Built-in and host-written capabilities use the same six hooks,
 * and hooks run in the order the capabilities are listed.
 */
export interface Capability {
  readonly name: string;
  /** Sections of the picture every run starts from. */
  readonly recall?: (ctx: RunContext) => Effect.Effect<ReadonlyArray<Section>, StoreError>;
  /** Receives the tools gathered so far and returns the new list: add, wrap or remove. */
  readonly tools?: (tools: ReadonlyArray<BotTool>, ctx: RunContext) => ReadonlyArray<BotTool>;
  /** Whether a due event runs now. A drop wins over a defer; of two defers the later wins. */
  readonly admit?: (event: BotEvent, ctx: BotContext) => Effect.Effect<Admission, StoreError>;
  readonly beforeSend?: (
    message: BotMessage,
    ctx: BotContext,
  ) => Effect.Effect<SendDecision, StoreError>;
  /**
   * Runs after every run that reached the brain, failed ones included (`run.status` tells), before
   * the commit; add changes through `ctx.draft`. After a failure the draft is a fresh one: what
   * the failed run wrote is gone, what this hook writes is kept.
   */
  readonly afterRun?: (run: RunRecord, ctx: RunContext) => Effect.Effect<void, StoreError>;
  /** Event kinds this capability owns. */
  readonly handle?: {
    readonly [kind: string]: (
      events: ReadonlyArray<BotEvent>,
      ctx: RunContext,
    ) => Effect.Effect<Handling, StoreError>;
  };
}

export const RUN: Admission = { _tag: "Run" };
export const SEND: SendDecision = { _tag: "Send" };
