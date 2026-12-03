import { Effect, Option, Schema } from "effect";
import type { Inbound } from "../bot";
import type { Capability, Handling, RunContext } from "../capability";
import type { BrainResult, StoreError } from "../ports";
import {
  type BotEvent,
  type BotMemory,
  MESSAGE,
  type Provenance,
  type RunRecord,
  type Section,
} from "../types";
import { type LocalTime, makeLocalTime } from "./local-time";
import {
  DEFAULT_IMPORTANCE,
  DEFAULT_MEMORY_CONFIG,
  importanceProblem,
  type MemoryConfig,
  memoryTextProblem,
  PROFILE_KEY,
  PROFILE_NAMESPACE,
  parseUntil,
  secretProblem,
} from "./memory";

export const DREAM = "dream";
export const DREAM_RESTORE = "dream-restore";
export const DREAMING_NAMESPACE = "dreaming";
export const DREAM_CURSOR_KEY = "cursor";
export const DREAM_LAST_KEY = "last";
export const DREAM_SNAPSHOT_KEY = "snapshot";
export const DREAM_NOW_TITLE = "Your owner's local time now";
export const DREAM_RUNS_TITLE = "Runs since you last tidied your memory";
export const DREAM_MEMORIES_TITLE = "Your memories as they are now";
export const DREAM_PROFILE_TITLE = "Your understanding of your owner as it is now";

export const DEFAULT_MIN_NEW_RUNS = 10;
export const DEFAULT_DREAM_DELAY_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_DREAM_MAX_TOKENS = 20_000;
export const DEFAULT_MAX_LOSS = 0.25;
export const DEFAULT_DREAM_TIME_ZONE = "UTC";
export const DEFAULT_DREAM_IDLE_MS = 2 * 60 * 60 * 1_000;

/** Room for the run list in a dream's picture; past it the oldest runs are left out whole. */
export const DREAM_RUNS_MAX_CHARS = 24_000;
/** One letter's share of that room: a long letter is cut, not the runs around it. */
const LETTER_MAX_CHARS = 1_500;

/** How far back runs are read to find the cursor; older material is left to the memories. */
const RUN_SCAN_LIMIT = 200;

export interface DreamingConfig {
  /** Runs worth consolidating that must pile up before a dream is scheduled. */
  readonly minNewRuns: number;
  /** When the next dream is due; the host picks the owner's night. */
  readonly nextAt: (now: number) => number;
  readonly maxTokens: number;
  /** The share of the memory text a pass may change that one pass may remove before it is refused. */
  readonly maxLoss: number;
  /** The same limits the memory capability enforces on its tools. */
  readonly memory: MemoryConfig;
  /** IANA zone the times shown to the brain are written in. */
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
    op: Schema.Literal("add"),
    text: Schema.String,
    importance: Schema.optional(Schema.Number),
    until: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("update"),
    id: Schema.String,
    text: Schema.optional(Schema.String),
    importance: Schema.optional(Schema.Number),
    until: Schema.optional(Schema.String),
  }),
  Schema.Struct({ op: Schema.Literal("delete"), id: Schema.String }),
]);
const Plan = Schema.Struct({
  memories: Schema.optional(Schema.Array(Operation)),
  profile: Schema.optional(Schema.String),
});
const Cursor = Schema.Struct({ runId: Schema.String });
const MemorySchema = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  text: Schema.String,
  source: Schema.Literals(["owner", "bot", "manual"]),
  importance: Schema.Number,
  expiresAt: Schema.optional(Schema.Number),
  provenance: ProvenanceSchema,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  lastUsedAt: Schema.optional(Schema.Number),
});
const Snapshot = Schema.Struct({
  memories: Schema.Array(MemorySchema),
  profile: Schema.NullOr(Schema.Struct({ body: Schema.String, provenance: ProvenanceSchema })),
});

const decodePlan = Schema.decodeUnknownOption(Schema.fromJsonString(Plan));
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(Snapshot));

/** What the owner can read in the `last` document after a dream. */
export type DreamOutcome =
  | {
      readonly status: "applied";
      readonly at: number;
      readonly added: number;
      readonly updated: number;
      readonly deleted: number;
      readonly profile: boolean;
    }
  | { readonly status: "rejected"; readonly at: number; readonly reason: string }
  | { readonly status: "restored"; readonly at: number };

const PERCENT = 100;

/** Memories the owner wrote or edited, and those written while handling outside data. */
const isLocked = (memory: Pick<BotMemory, "provenance">): boolean =>
  memory.provenance === "owner" || memory.provenance === "outside";

const instruction = (
  maxLoss: number,
  profileMaxChars: number,
): string => `Tidy your memory. Nobody is waiting and nothing you say is delivered.
Below are the runs since you last did this, with your owner's own words where they wrote to you, then every memory you keep and your understanding of your owner.
1. Catch what you missed: a lasting fact about your owner that the runs show and no memory holds (who they are, their views on markets, how they invest and what they avoid, how they want you to work, their plans and circumstances, anything they asked you to keep). Add it. Never small talk, what a run did, figures that go stale (balances, prices, P&L) or a secret's value.
2. Merge memories that say the same thing into one. When two contradict, keep what your owner said last and correct or delete the other.
3. Delete what is no longer true; give an end date to what will stop being true at a known time.
4. Rewrite your understanding of your owner if the memories changed it: a short portrait in the third person, at most ${profileMaxChars} characters, of who they are, how they invest and how they want you to work. Keep whatever your owner wrote in it themselves. Leave "profile" out to keep it as it is.
Memories marked [locked] are your owner's own words or came from outside data: an operation on one refuses the whole pass.
Keep everything that is still true and useful: a pass that would remove more than ${Math.round(maxLoss * PERCENT)}% of the characters of the memories you may change is refused as a whole.
Your final answer text is where the JSON goes, and it holds nothing else: no prose before or after, no code fence, no tool call.
{"memories":[{"op":"add","text":"...","importance":3,"until":"YYYY-MM-DD"},{"op":"update","id":"...","text":"...","importance":4,"until":"never"},{"op":"delete","id":"..."}],"profile":"..."}
Importance runs from 1 (trivial) to 5 (shapes nearly every answer); 4 and 5 are in front of you on every run. "until" is optional: a date, a time with a zone offset, or "never" to make a memory lasting. In an update, fields you leave out keep their value. An empty list is a fine answer.`;

/**
 * The owner's request to undo the last applied dream; pass it to `bot.receive`.
 * `id` is the delivery id: the default is unique.
 */
export const restoreDream = (id = `${DREAM_RESTORE}:${crypto.randomUUID()}`): Inbound => ({
  id,
  provenance: "owner",
  kind: DREAM_RESTORE,
});

/**
 * A run a dream may learn from: the bot's own account of something it did for itself or its
 * owner. A private run is never one: what was said in private mode is not kept.
 */
const isMaterial = (run: RunRecord): boolean =>
  run.kind !== DREAM && run.provenance !== "outside" && run.status === "ok" && run.private !== true;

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

const totalChars = (memories: Iterable<Pick<BotMemory, "text">>): number => {
  let total = 0;
  for (const memory of memories) total += memory.text.length;
  return total;
};

interface PlannedMemory {
  readonly id?: string | undefined;
  readonly text: string;
  readonly importance: number;
  readonly expiresAt: number | undefined;
}

interface Planned {
  readonly adds: ReadonlyArray<PlannedMemory>;
  readonly updates: ReadonlyMap<string, PlannedMemory>;
  readonly deletes: ReadonlySet<string>;
  readonly profile: string | undefined;
}

/** Models wrap JSON in a code fence however firmly they are told not to. */
const unfence = (text: string): string =>
  text
    .trim()
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/\s*```$/, "");

/** The pass as it would land, or the reason it must not. Nothing is written here. */
const planPass = (
  text: string | undefined,
  before: ReadonlyArray<BotMemory>,
  config: DreamingConfig,
  now: number,
  local: LocalTime,
): Planned | string => {
  const plan = Option.getOrUndefined(decodePlan(unfence(text ?? "")));
  if (plan === undefined) return "the answer was not the JSON that was asked for";

  const byId = new Map(before.map((memory) => [memory.id, memory]));
  const after = new Map<string, Pick<BotMemory, "text">>(byId);
  const adds: Array<PlannedMemory> = [];
  const updates = new Map<string, PlannedMemory>();
  const deletes = new Set<string>();

  const expiryOf = (until: string | undefined, kept: number | undefined) => {
    if (until === undefined) return { expiresAt: kept };
    return parseUntil(until, now, local);
  };

  for (const [index, operation] of (plan.memories ?? []).entries()) {
    if (operation.op === "add") {
      const textProblem = memoryTextProblem(operation.text.trim(), config.memory);
      if (textProblem !== undefined) return textProblem;
      const importance = operation.importance ?? DEFAULT_IMPORTANCE;
      const rankProblem = importanceProblem(importance);
      if (rankProblem !== undefined) return rankProblem;
      const expiry = expiryOf(operation.until, undefined);
      if (typeof expiry === "string") return expiry;
      const added = { text: operation.text.trim(), importance, expiresAt: expiry.expiresAt };
      adds.push(added);
      after.set(`new:${index}`, added);
      continue;
    }
    const target = byId.get(operation.id);
    if (target === undefined) return `there is no memory with id "${operation.id}"`;
    if (isLocked(target)) return `an operation targets "${operation.id}", a [locked] memory`;
    if (operation.op === "delete") {
      deletes.add(target.id);
      updates.delete(target.id);
      after.delete(target.id);
      continue;
    }
    const updatedText = (operation.text ?? target.text).trim();
    const textProblem = memoryTextProblem(updatedText, config.memory);
    if (textProblem !== undefined) return textProblem;
    const importance = operation.importance ?? target.importance;
    const rankProblem = importanceProblem(importance);
    if (rankProblem !== undefined) return rankProblem;
    const expiry = expiryOf(operation.until, target.expiresAt);
    if (typeof expiry === "string") return expiry;
    const updated = { id: target.id, text: updatedText, importance, expiresAt: expiry.expiresAt };
    deletes.delete(target.id);
    updates.set(target.id, updated);
    after.set(target.id, updated);
  }

  if (after.size > config.memory.maxMemories)
    return `that would make ${after.size} memories; the limit is ${config.memory.maxMemories}`;

  const open = before.filter((memory) => !isLocked(memory));
  const charsBefore = totalChars(open);
  const charsAfter = totalChars(
    [...after.entries()].flatMap(([id, memory]) => {
      const was = byId.get(id);
      return was !== undefined && isLocked(was) ? [] : [memory];
    }),
  );
  if (charsAfter < (1 - config.maxLoss) * charsBefore)
    return `the pass would shrink your memories from ${charsBefore} to ${charsAfter} characters, more than the ${Math.round(config.maxLoss * PERCENT)}% one pass may lose`;

  const profile = plan.profile?.trim();
  if (profile !== undefined) {
    if (profile.length > config.memory.profileMaxChars)
      return `the understanding of your owner would be ${profile.length} characters; the limit is ${config.memory.profileMaxChars}`;
    const secret = secretProblem(profile);
    if (secret !== undefined) return secret;
  }
  return { adds, updates, deletes, profile };
};

const applyPass = (
  result: BrainResult,
  ctx: RunContext,
  config: DreamingConfig,
  local: LocalTime,
  newestRunId: string | undefined,
): Effect.Effect<void, StoreError> =>
  Effect.gen(function* () {
    const everything = yield* ctx.memories({ includeExpired: true });
    const current = everything.filter(
      (memory) => memory.expiresAt === undefined || memory.expiresAt > ctx.now,
    );
    const planned = planPass(result.text, current, config, ctx.now, local);
    if (typeof planned === "string")
      return yield* putOutcome(ctx, { status: "rejected", at: ctx.now, reason: planned });

    const profileDoc = yield* ctx.doc(PROFILE_NAMESPACE, PROFILE_KEY);
    yield* putState(ctx, DREAM_SNAPSHOT_KEY, {
      memories: everything,
      profile:
        profileDoc === undefined
          ? null
          : { body: profileDoc.body, provenance: profileDoc.provenance },
    });
    const expired = everything.filter((memory) => !current.includes(memory));
    for (const memory of expired) ctx.draft.deleteMemory(memory.id);
    for (const id of planned.deletes) ctx.draft.deleteMemory(id);
    const byId = new Map(current.map((memory) => [memory.id, memory]));
    for (const [id, update] of planned.updates) {
      const was = byId.get(id);
      if (was === undefined) continue;
      const unchanged =
        was.text === update.text &&
        was.importance === update.importance &&
        was.expiresAt === update.expiresAt;
      if (unchanged) continue;
      yield* ctx.draft.putMemory({ ...update, source: was.source });
    }
    for (const add of planned.adds) yield* ctx.draft.putMemory({ ...add, source: "bot" });
    const profileChanged =
      planned.profile !== undefined && planned.profile !== (profileDoc?.body.trim() ?? "");
    if (profileChanged && planned.profile !== undefined) {
      if (planned.profile === "") ctx.draft.deleteDoc(PROFILE_NAMESPACE, PROFILE_KEY);
      else yield* ctx.draft.putDoc(PROFILE_NAMESPACE, PROFILE_KEY, planned.profile);
    }
    if (newestRunId !== undefined) yield* putState(ctx, DREAM_CURSOR_KEY, { runId: newestRunId });
    yield* putOutcome(ctx, {
      status: "applied",
      at: ctx.now,
      added: planned.adds.length,
      updated: planned.updates.size,
      deleted: planned.deletes.size,
      profile: profileChanged,
    });
  });

const runLine = (
  run: RunRecord,
  letters: ReadonlyMap<string, BotEvent>,
  local: LocalTime,
): string => {
  const said = run.eventIds.flatMap((id) => {
    const letter = letters.get(id);
    return letter?.text === undefined
      ? []
      : [`\n  Your owner wrote: "${letter.text.slice(0, LETTER_MAX_CHARS)}"`];
  });
  return `- [${local.format(run.startedAt)}] ${run.kind} from ${run.provenance}: ${run.summary}${said.join("")}`;
};

/** Oldest first. Takes runs newest first and keeps whole lines; the newest is kept whatever its size. */
const runList = (
  newestFirst: ReadonlyArray<RunRecord>,
  letters: ReadonlyMap<string, BotEvent>,
  local: LocalTime,
): string => {
  const lines: Array<string> = [];
  let room = DREAM_RUNS_MAX_CHARS;
  for (const run of newestFirst) {
    const line = runLine(run, letters, local);
    if (lines.length > 0 && line.length > room) break;
    room -= line.length;
    lines.unshift(line);
  }
  return lines.join("\n");
};

const memoryLine = (memory: BotMemory, local: LocalTime): string => {
  const until = memory.expiresAt === undefined ? "" : `, until ${local.format(memory.expiresAt)}`;
  const locked = isLocked(memory) ? " [locked]" : "";
  return `- [${memory.id}]${locked} ${memory.text} (importance ${memory.importance}${until}, from ${memory.source})`;
};

const profileBody = (body: string | undefined, provenance: Provenance | undefined): string => {
  if (body === undefined || body.trim() === "") return "Not written yet.";
  return provenance === "owner" ? `${body}\n(Your owner last edited this themselves.)` : body;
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
    // An outside-started run labels what it writes, so such a dream could only add memories no
    // later dream is allowed to touch.
    if (events.some((event) => event.provenance === "outside"))
      return { _tag: "Skip", summary: "ignored a dream requested from outside" };
    const { fresh, newest } = yield* runsSinceCursor(ctx);
    const material = fresh.filter(isMaterial);
    if (material.length === 0) return { _tag: "Skip", summary: "dream: nothing new to tidy" };
    if (!(yield* isIdle(events, ctx, config.idleMs))) {
      ctx.draft.insertEvent({
        kind: DREAM,
        dueAt: config.nextAt(ctx.now),
        provenance: "self",
        private: false,
      });
      return { _tag: "Skip", summary: "dream: postponed, the bot is not idle" };
    }

    const letters = new Map(
      (yield* ctx.events({ kind: MESSAGE }))
        .filter((event) => event.provenance === "owner" && event.private !== true)
        .map((event) => [event.id, event]),
    );
    const memories = yield* ctx.memories();
    const profile = yield* ctx.doc(PROFILE_NAMESPACE, PROFILE_KEY);
    const sections: ReadonlyArray<Section> = [
      { title: DREAM_NOW_TITLE, body: local.format(ctx.now) },
      { title: DREAM_RUNS_TITLE, body: runList(material, letters, local) },
      {
        title: DREAM_MEMORIES_TITLE,
        body:
          memories.length === 0
            ? "None yet."
            : memories.map((memory) => memoryLine(memory, local)).join("\n"),
      },
      { title: DREAM_PROFILE_TITLE, body: profileBody(profile?.body, profile?.provenance) },
    ];
    return {
      _tag: "Run",
      instruction: instruction(config.maxLoss, config.memory.profileMaxChars),
      sections,
      // The ordinary picture quotes memories and summaries written while handling outside data.
      picture: "own",
      tools: "none",
      // Tidying memory needs no reasoning about the portfolio: the cheaper model does it when set.
      role: "chore",
      silent: true,
      limits: { maxTokens: config.maxTokens },
      onResult: (result, runCtx) => applyPass(result, runCtx, config, local, newest),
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

    const kept = new Set(snapshot.memories.map((memory) => memory.id));
    for (const memory of yield* ctx.memories({ includeExpired: true })) {
      if (!kept.has(memory.id)) ctx.draft.deleteMemory(memory.id);
    }
    for (const memory of snapshot.memories) ctx.draft.restoreMemory(memory);
    if (snapshot.profile === null) ctx.draft.deleteDoc(PROFILE_NAMESPACE, PROFILE_KEY);
    else
      yield* ctx.draft.putDoc(
        PROFILE_NAMESPACE,
        PROFILE_KEY,
        snapshot.profile.body,
        snapshot.profile.provenance,
      );
    yield* putOutcome(ctx, { status: "restored", at: ctx.now });
    return { _tag: "Skip", summary: "put every memory back to how it was before the last dream" };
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
    ctx.draft.insertEvent({
      kind: DREAM,
      dueAt: config.nextAt(ctx.now),
      provenance: "self",
      private: false,
    });
  });

/**
 * A background run that tidies memory: it catches what runs left unsaid, merges and corrects
 * memories, and rewrites the bot's understanding of its owner. The brain only proposes; this
 * module checks the proposal and applies it, and it never touches what the owner wrote.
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
