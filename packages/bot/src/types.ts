/**
 * Who caused something: `owner` only for what the owner did directly, `outside` for anything
 * tainted by outside data (webhooks, pages), `self` for the bot's own doing.
 */
export type Provenance = "owner" | "self" | "outside";

/** Kinds the kernel itself knows. Capabilities add their own through `handle`. */
export const MESSAGE = "message";
export const WAKE = "wake";
export const FIRST_RUN = "first-run";

export type EventStatus = "pending" | "done" | "dead" | "cancelled";

/** Everything that can start a run. A wake-up is an event due in the future. */
export interface BotEvent {
  readonly id: string;
  readonly owner: string;
  readonly kind: string;
  readonly thread: string;
  readonly provenance: Provenance;
  readonly dueAt: number;
  readonly createdAt: number;
  readonly status: EventStatus;
  /** Counted when a run claims the event, so a run cut by a crash is a spent attempt. */
  readonly attempts: number;
  /** Set while a run holds the event; still set after a restart means the run was cut. */
  readonly claimedAt?: number | undefined;
  readonly text?: string | undefined;
  /** The destination a reply goes back to ("answer where asked"). */
  readonly source?: string | undefined;
  readonly payload?: unknown;
  readonly reason?: string | undefined;
  /** The model the owner picked for this conversation; opaque here, and absent on the bot's own events. */
  readonly model?: string | undefined;
  /** Written in private mode: its run neither reads nor keeps memories, and later runs never see it. */
  readonly private?: boolean | undefined;
}

export type MessageStatus = "pending" | "sending" | "sent" | "failed" | "unknown" | "dropped";

/** Something the bot says. Delivery is the kernel's job, never the brain's. */
export interface BotMessage {
  readonly id: string;
  readonly owner: string;
  readonly thread: string;
  readonly to: string;
  readonly text: string;
  readonly provenance: Provenance;
  readonly runId: string;
  /** A reply answers an owner message; anything else is the bot speaking unprompted. */
  readonly reply: boolean;
  /** Written by the system, not the brain: a failure notice, a refusal, a request. Never held back as chatter. */
  readonly system?: boolean | undefined;
  /** The owner must act on it before morning, so it is delivered even while they sleep. */
  readonly urgent?: boolean | undefined;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly dueAt: number;
  readonly createdAt: number;
  readonly sentAt?: number | undefined;
  readonly reason?: string | undefined;
  /** Said in a private run. */
  readonly private?: boolean | undefined;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface ToolCallRecord {
  readonly name: string;
  readonly ok: boolean;
  /** The arguments as JSON, cut to `TOOL_TRACE_MAX_CHARS`; absent in a private run. */
  readonly args?: string | undefined;
  /** What came back (the failure's reason when it failed), as JSON, cut the same way. */
  readonly result?: string | undefined;
}

export type RunStatus = "ok" | "skipped" | "failed" | "stopped";

/** The audit record of one run, silent ones included. `summary` is what later runs read. */
export interface RunRecord {
  readonly id: string;
  readonly owner: string;
  readonly kind: string;
  readonly thread: string;
  readonly provenance: Provenance;
  readonly eventIds: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly status: RunStatus;
  readonly error?: string | undefined;
  readonly usage: Usage;
  readonly toolCalls: ReadonlyArray<ToolCallRecord>;
  readonly messageIds: ReadonlyArray<string>;
  readonly summary: string;
  /** What the brain called the exchange; a run that names the same topic as the one before continues it. */
  readonly topic?: string | undefined;
  /** The model that answered, as the brain reported it. */
  readonly model?: string | undefined;
  /** Started by a private event: nothing of it reaches memory or a later non-private run. */
  readonly private?: boolean | undefined;
}

/** A versioned document in a capability's own namespace. Every earlier version is kept. */
export interface BotDoc {
  readonly owner: string;
  readonly namespace: string;
  readonly key: string;
  readonly body: string;
  readonly version: number;
  readonly provenance: Provenance;
  readonly updatedAt: number;
}

/** A text file the bot keeps in its own space, by a relative path. */
export interface BotFile {
  readonly owner: string;
  /** Relative and `/`-separated, e.g. `reports/2026-w49.md`. */
  readonly path: string;
  readonly content: string;
  /** UTF-8 bytes of `content`. */
  readonly size: number;
  readonly provenance: Provenance;
  readonly updatedAt: number;
}

/** A file as listed: everything but its content. */
export type BotFileInfo = Omit<BotFile, "content">;

/** One write. A run's changes reach the store together, in a single `commit`. */
export type Change =
  | { readonly _tag: "EventInsert"; readonly event: BotEvent }
  | { readonly _tag: "EventUpdate"; readonly event: BotEvent }
  | { readonly _tag: "EventDelete"; readonly owner: string; readonly id: string }
  | { readonly _tag: "MessagePut"; readonly message: BotMessage }
  | { readonly _tag: "DocPut"; readonly doc: BotDoc }
  | {
      readonly _tag: "DocDelete";
      readonly owner: string;
      readonly namespace: string;
      readonly key: string;
    }
  | { readonly _tag: "RunPut"; readonly run: RunRecord }
  | {
      readonly _tag: "FilePut";
      readonly file: BotFile;
      /** Keep what it holds now as a version its owner can go back to. */
      readonly history?: boolean | undefined;
    }
  | { readonly _tag: "FileDelete"; readonly owner: string; readonly path: string };

/** A titled block of the picture every run starts from. */
export interface Section {
  readonly title: string;
  readonly body: string;
}

export interface Limits {
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly maxMillis: number;
  readonly maxTokens: number;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

export const totalTokens = (usage: Usage): number => usage.inputTokens + usage.outputTokens;
