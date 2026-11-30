import { Effect, Option, Schema } from "effect";
import type { Inbound } from "../bot";
import type { Capability, Handling, RunContext } from "../capability";
import type { BrainResult, StoreError } from "../ports";
import type { BotEvent, Provenance, RunRecord, Section } from "../types";
import { type LocalTime, makeLocalTime } from "./local-time";
import {
  capsProblem,
  DEFAULT_MEMORY_CONFIG,
  encodeNoteBody,
  type MemoryConfig,
  NOTES_NAMESPACE,
  type Note,
  type NoteBody,
  nextNoteBody,
  noteProblem,
  OUTSIDE_NOTE_LABEL,
  readNotes,
} from "./memory";

export const DREAM = "dream";
export const DREAM_RESTORE = "dream-restore";
export const DREAMING_NAMESPACE = "dreaming";
export const DREAM_CURSOR_KEY = "cursor";
export const DREAM_LAST_KEY = "last";
export const DREAM_SNAPSHOT_KEY = "snapshot";
export const DREAM_NOW_TITLE = "Your owner's local time now";
export const DREAM_RUNS_TITLE = "Runs since you last tidied your notes";
export const DREAM_NOTES_TITLE = "Your notes as they are now";

export const DEFAULT_MIN_NEW_RUNS = 10;
export const DEFAULT_DREAM_DELAY_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_DREAM_MAX_TOKENS = 20_000;
export const DEFAULT_MAX_LOSS = 0.25;
export const DEFAULT_DREAM_TIME_ZONE = "UTC";
export const DEFAULT_DREAM_IDLE_MS = 2 * 60 * 60 * 1_000;

/** Room for the run list in a dream's picture; past it the oldest runs are left out whole. */
export const DREAM_RUNS_MAX_CHARS = 24_000;

/** How far back runs are read to find the cursor; older material is left to the notes. */
const RUN_SCAN_LIMIT = 200;

export interface DreamingConfig {
  /** Runs worth consolidating that must pile up before a dream is scheduled. */
  readonly minNewRuns: number;
  /** When the next dream is due; the host picks the owner's night. */
  readonly nextAt: (now: number) => number;
  readonly maxTokens: number;
  /** The share of all note text one pass may remove before it is refused as a whole. */
  readonly maxLoss: number;
  /** The same caps the memory capability enforces on its tools. */
  readonly memory: MemoryConfig;
  /** IANA zone the run times shown to the brain are written in. */
  readonly timeZone: string;
  /**
   * The quiet a dream needs on both sides: no other run that reached the brain started within
   * it, and no other event is due within it. Otherwise the dream moves to `nextAt`.
   */
  readonly idleMs: number;
}

export const DEFAULT_DREAMING_CONFIG: DreamingConfig = {
  minNewRuns: DEFAULT_MIN_NEW_RUNS,
  nextAt: (now) => now + DEFAULT_DREAM_DELAY_MS,
  maxTokens: DEFAULT_DREAM_MAX_TOKENS,
  maxLoss: DEFAULT_MAX_LOSS,
  memory: DEFAULT_MEMORY_CONFIG,
  timeZone: DEFAULT_DREAM_TIME_ZONE,
  idleMs: DEFAULT_DREAM_IDLE_MS,
};

const ProvenanceSchema = Schema.Literals(["owner", "self", "outside"]);

const Operation = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("write"),
    name: Schema.String,
    text: Schema.String,
    description: Schema.optional(Schema.String),
    pinned: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ op: Schema.Literal("delete"), name: Schema.String }),
]);
const Plan = Schema.Struct({ operations: Schema.Array(Operation) });
const Cursor = Schema.Struct({ runId: Schema.String });
const Snapshot = Schema.Struct({
  notes: Schema.Array(
    Schema.Struct({ name: Schema.String, body: Schema.String, provenance: ProvenanceSchema }),
  ),
});

const decodePlan = Schema.decodeUnknownOption(Schema.fromJsonString(Plan));
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(Snapshot));

/** What the owner can read in the `last` document after a dream. */
export type DreamOutcome =
  | {
      readonly status: "applied";
      readonly at: number;
      readonly written: number;
      readonly deleted: number;
    }
  | { readonly status: "rejected"; readonly at: number; readonly reason: string }
  | { readonly status: "restored"; readonly at: number };

const PERCENT = 100;

const instruction = (
  maxLoss: number,
): string => `Tidy your long-term notes. Nobody is waiting and nothing you say is delivered.
Below are the runs since you last did this and your notes in full. Consolidate:
- merge notes that say the same thing into one;
- drop what is stale or was proven wrong;
- promote what keeps recurring in the runs into a note, so it outlives the timeline.
Keep everything that is still true and useful: a pass that would leave fewer than ${Math.round((1 - maxLoss) * PERCENT)}% of the characters now in your notes is refused as a whole.
Your final answer text is where the JSON goes, and it holds nothing else: no prose before or after, no code fence, no tool call.
{"operations":[{"op":"write","name":"...","text":"...","description":"...","pinned":false},{"op":"delete","name":"..."}]}
A write replaces the whole note; "description" and "pinned" are optional. An empty list is a fine answer.`;

/**
 * The owner's request to undo the last applied dream; pass it to `bot.receive`.
 * `id` is the delivery id: the default is unique.
 */
export const restoreDream = (id = `${DREAM_RESTORE}:${crypto.randomUUID()}`): Inbound => ({
  id,
  provenance: "owner",
  kind: DREAM_RESTORE,
});

/** A run a dream may learn from: the bot's own account of something it did for itself or its owner. */
const isMaterial = (run: RunRecord): boolean =>
  run.kind !== DREAM && run.provenance !== "outside" && run.status === "ok";

const readCursor = (ctx: RunContext): Effect.Effect<string | undefined, StoreError> =>
  Effect.map(ctx.doc(DREAMING_NAMESPACE, DREAM_CURSOR_KEY), (doc) =>
    doc === undefined ? undefined : Option.getOrUndefined(decodeCursor(doc.body))?.runId,
  );

/** Newest first, like the store returns them. A cursor that scrolled out of the scan counts all. */
const runsSinceCursor = (
  ctx: RunContext,
): Effect.Effect<
  { readonly fresh: ReadonlyArray<RunRecord>; readonly newest: string | undefined },
  StoreError
> =>
  Effect.gen(function* () {
    const cursor = yield* readCursor(ctx);
    const runs = yield* ctx.runs(RUN_SCAN_LIMIT);
    const at = runs.findIndex((run) => run.id === cursor);
    return { fresh: at < 0 ? runs : runs.slice(0, at), newest: runs.at(0)?.id };
  });

/** The system's own records, so `self` whatever started the run. */
const putState = (ctx: RunContext, key: string, value: unknown) =>
  Effect.asVoid(ctx.draft.putDoc(DREAMING_NAMESPACE, key, JSON.stringify(value), "self"));

const putOutcome = (ctx: RunContext, outcome: DreamOutcome) =>
  putState(ctx, DREAM_LAST_KEY, outcome);

const totalChars = (notes: Iterable<Pick<NoteBody, "text">>): number => {
  let total = 0;
  for (const note of notes) total += note.text.length;
  return total;
};

interface Planned {
  readonly writes: ReadonlyMap<string, NoteBody>;
  readonly deletes: ReadonlySet<string>;
}

/** The pass as it would land, or the reason it must not. Nothing is written here. */
/** Models wrap JSON in a code fence however firmly they are told not to. */
const unfence = (text: string): string =>
  text
    .trim()
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/\s*```$/, "");

const planPass = (
  text: string | undefined,
  before: ReadonlyArray<NoteBody & { readonly name: string; readonly provenance: Provenance }>,
  config: DreamingConfig,
): Planned | string => {
  const plan = Option.getOrUndefined(decodePlan(unfence(text ?? "")));
  if (plan === undefined) return "the answer was not the JSON that was asked for";

  const outside = new Set(
    before.filter((note) => note.provenance === "outside").map((note) => note.name),
  );
  const after = new Map<string, NoteBody>(before.map((note) => [note.name, note]));
  const original = new Map<string, NoteBody>(after);
  const writes = new Map<string, NoteBody>();
  const deletes = new Set<string>();

  for (const operation of plan.operations) {
    const { name } = operation;
    if (outside.has(name)) return `an operation targets "${name}", a note ${OUTSIDE_NOTE_LABEL}`;
    if (operation.op === "delete") {
      after.delete(name);
      writes.delete(name);
      if (original.has(name)) deletes.add(name);
      continue;
    }
    const body = nextNoteBody(name, after.get(name), operation);
    const problem = noteProblem(name, body, config.memory);
    if (problem !== undefined) return problem;
    after.set(name, body);
    deletes.delete(name);
    const was = original.get(name);
    if (was !== undefined && encodeNoteBody(was) === encodeNoteBody(body)) writes.delete(name);
    else writes.set(name, body);
  }

  const cap = capsProblem([...after.values()], config.memory);
  if (cap !== undefined) return cap;

  const charsBefore = totalChars(before);
  const charsAfter = totalChars(after.values());
  if (charsAfter < (1 - config.maxLoss) * charsBefore)
    return `the pass would shrink the notes from ${charsBefore} to ${charsAfter} characters, more than the ${Math.round(config.maxLoss * PERCENT)}% one pass may lose`;

  return { writes, deletes };
};

const applyPass = (
  result: BrainResult,
  ctx: RunContext,
  config: DreamingConfig,
  newestRunId: string | undefined,
): Effect.Effect<void, StoreError> =>
  Effect.gen(function* () {
    const planned = planPass(result.text, yield* readNotes(ctx), config);
    if (typeof planned === "string")
      return yield* putOutcome(ctx, { status: "rejected", at: ctx.now, reason: planned });

    // Raw documents, not parsed notes: the undo must put back exactly what was there.
    const docs = yield* ctx.docs(NOTES_NAMESPACE);
    yield* putState(ctx, DREAM_SNAPSHOT_KEY, {
      notes: docs.map((doc) => ({ name: doc.key, body: doc.body, provenance: doc.provenance })),
    });
    for (const name of planned.deletes) ctx.draft.deleteDoc(NOTES_NAMESPACE, name);
    for (const [name, body] of planned.writes)
      yield* ctx.draft.putDoc(NOTES_NAMESPACE, name, encodeNoteBody(body));
    if (newestRunId !== undefined) yield* putState(ctx, DREAM_CURSOR_KEY, { runId: newestRunId });
    yield* putOutcome(ctx, {
      status: "applied",
      at: ctx.now,
      written: planned.writes.size,
      deleted: planned.deletes.size,
    });
  });

const runLine = (run: RunRecord, local: LocalTime): string =>
  `- [${local.format(run.startedAt)}] ${run.kind} from ${run.provenance}: ${run.summary}`;

/** Oldest first. Takes runs newest first and keeps whole lines; the newest is kept whatever its size. */
const runList = (newestFirst: ReadonlyArray<RunRecord>, local: LocalTime): string => {
  const lines: Array<string> = [];
  let room = DREAM_RUNS_MAX_CHARS;
  for (const run of newestFirst) {
    const line = runLine(run, local);
    if (lines.length > 0 && line.length > room) break;
    room -= line.length;
    lines.unshift(line);
  }
  return lines.join("\n");
};

const LOCKED_NOTES_HEAD = `Notes you cannot change here, by name and description only, because they were ${OUTSIDE_NOTE_LABEL}. An operation on one of them refuses the whole pass, so do not rewrite, delete or recreate them under another name:`;

const notesBody = (notes: ReadonlyArray<Note>): string => {
  const open = notes.filter((note) => note.provenance !== "outside");
  const locked = notes.filter((note) => note.provenance === "outside");
  const parts = [
    ...open.map(
      (note) =>
        `## ${note.name}${note.pinned ? " (pinned)" : ""} — ${note.description}\n${note.text}`,
    ),
    ...(locked.length === 0
      ? []
      : [
          [LOCKED_NOTES_HEAD, ...locked.map((note) => `- ${note.name} — ${note.description}`)].join(
            "\n",
          ),
        ]),
  ];
  return parts.length === 0 ? "No notes yet." : parts.join("\n\n");
};

/** A dream has no tools: it cannot look or warn, so it must not take a turn while the bot is busy. */
const isIdle = (
  events: ReadonlyArray<BotEvent>,
  ctx: RunContext,
  idleMs: number,
): Effect.Effect<boolean, StoreError> =>
  Effect.gen(function* () {
    const handling = new Set(events.map((event) => event.id));
    const soon = yield* ctx.events({ status: "pending", dueBefore: ctx.now + idleMs });
    if (soon.some((event) => !handling.has(event.id))) return false;
    const last = (yield* ctx.runs(RUN_SCAN_LIMIT)).find(
      (run) => run.kind !== DREAM && run.status !== "skipped",
    );
    return last === undefined || ctx.now - last.startedAt >= idleMs;
  });

const dream = (
  events: ReadonlyArray<BotEvent>,
  ctx: RunContext,
  config: DreamingConfig,
  local: LocalTime,
): Effect.Effect<Handling, StoreError> =>
  Effect.gen(function* () {
    // An outside-started run labels the notes it writes, so such a dream could only add notes
    // no later dream is allowed to touch.
    if (events.some((event) => event.provenance === "outside"))
      return { _tag: "Skip", summary: "ignored a dream requested from outside" };
    const { fresh, newest } = yield* runsSinceCursor(ctx);
    const material = fresh.filter(isMaterial);
    if (material.length === 0) return { _tag: "Skip", summary: "dream: nothing new to tidy" };
    if (!(yield* isIdle(events, ctx, config.idleMs))) {
      ctx.draft.insertEvent({ kind: DREAM, dueAt: config.nextAt(ctx.now), provenance: "self" });
      return { _tag: "Skip", summary: "dream: postponed, the bot is not idle" };
    }

    const sections: ReadonlyArray<Section> = [
      { title: DREAM_NOW_TITLE, body: local.format(ctx.now) },
      { title: DREAM_RUNS_TITLE, body: runList(material, local) },
      { title: DREAM_NOTES_TITLE, body: notesBody(yield* readNotes(ctx)) },
    ];
    return {
      _tag: "Run",
      instruction: instruction(config.maxLoss),
      sections,
      // The ordinary picture quotes notes and summaries written while handling outside data.
      picture: "own",
      tools: "none",
      silent: true,
      limits: { maxTokens: config.maxTokens },
      onResult: (result, runCtx) => applyPass(result, runCtx, config, newest),
    };
  });

const undo = (
  events: ReadonlyArray<BotEvent>,
  ctx: RunContext,
): Effect.Effect<Handling, StoreError> =>
  Effect.gen(function* () {
    if (events.some((event) => event.provenance !== "owner"))
      return { _tag: "Skip", summary: "ignored a dream restore that is not from the owner" };
    const stored = yield* ctx.doc(DREAMING_NAMESPACE, DREAM_SNAPSHOT_KEY);
    const snapshot =
      stored === undefined ? undefined : Option.getOrUndefined(decodeSnapshot(stored.body));
    if (snapshot === undefined) return { _tag: "Skip", summary: "there is no dream to undo" };

    const current = new Map((yield* ctx.docs(NOTES_NAMESPACE)).map((doc) => [doc.key, doc]));
    const kept = new Set(snapshot.notes.map((note) => note.name));
    for (const name of current.keys()) {
      if (!kept.has(name)) ctx.draft.deleteDoc(NOTES_NAMESPACE, name);
    }
    for (const note of snapshot.notes) {
      const now = current.get(note.name);
      if (now?.body === note.body && now.provenance === note.provenance) continue;
      yield* ctx.draft.putDoc(NOTES_NAMESPACE, note.name, note.body, note.provenance);
    }
    yield* putOutcome(ctx, { status: "restored", at: ctx.now });
    return { _tag: "Skip", summary: "put every note back to how it was before the last dream" };
  });

const schedule = (
  run: RunRecord,
  ctx: RunContext,
  config: DreamingConfig,
): Effect.Effect<void, StoreError> =>
  Effect.gen(function* () {
    // A refused dream must not schedule its own retry: only new activity earns another pass.
    if (run.kind === DREAM) return;
    const pending = yield* ctx.events({ status: "pending", kind: DREAM });
    if (pending.length > 0) return;
    const { fresh } = yield* runsSinceCursor(ctx);
    // The run that just ended is not in the store until its commit.
    const count = fresh.filter(isMaterial).length + (isMaterial(run) ? 1 : 0);
    if (count < config.minNewRuns) return;
    ctx.draft.insertEvent({ kind: DREAM, dueAt: config.nextAt(ctx.now), provenance: "self" });
  });

/**
 * A background run that tidies the notes. The brain only proposes; this module checks the
 * proposal and applies it, and every write goes to the notes or to its own namespace.
 */
export const dreaming = (config?: Partial<DreamingConfig>): Capability => {
  const resolved: DreamingConfig = { ...DEFAULT_DREAMING_CONFIG, ...config };
  const local = makeLocalTime(resolved.timeZone);
  return {
    name: "dreaming",
    afterRun: (run, ctx) => schedule(run, ctx, resolved),
    handle: {
      [DREAM]: (events, ctx) => dream(events, ctx, resolved, local),
      [DREAM_RESTORE]: undo,
    },
  };
};
