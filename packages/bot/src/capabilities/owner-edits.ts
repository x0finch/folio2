import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import type { StoreError } from "../ports";
import type { Section } from "../types";

/** Where the host notes what the owner removed, since a deleted file or doc leaves nothing to read. */
export const OWNER_EDITS_NAMESPACE = "owner-edits";
export const REMOVALS_KEY = "removed";
/** Removals the note keeps; older ones have been seen by a run long ago. */
export const MAX_REMOVALS_KEPT = 50;
export const OWNER_EDITS_SECTION_TITLE = "What the user changed since your last run";

/** What the owner did to a task (a wake-up) on their screen. */
export const TASK_CHANGES = ["removed", "paused", "resumed", "ended"] as const;
export type TaskChange = (typeof TASK_CHANGES)[number];

/**
 * One removal as the host notes it: a file by its path, a document by its namespace and key, a
 * series by its name, or a task by its id with what happened to it.
 */
export const Removal = Schema.Struct({
  at: Schema.Finite,
  text: Schema.String,
  doc: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
  change: Schema.optional(Schema.Literals(TASK_CHANGES)),
  /** A series by its name. */
  series: Schema.optional(Schema.String),
  /** One of the bot's files by its path. */
  file: Schema.optional(Schema.String),
});
export type Removal = typeof Removal.Type;

const decodeRemovals = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Removal)));

/** How many recent runs are searched for the last one that showed the brain its picture. */
const RUNS_SEARCHED = 20;

const OBEY =
  "These are their own edits on their screens: take them as their current wishes. A file they edited (a memory, a skill, the index) now says what they want: follow it as it reads now and do not write back what they took out. Do not restore what they removed, define again a series they deleted, write again a file they deleted, or set again a task they removed or paused; if they still want it, they will say so. Cancel any wake-up that followed a skill they deleted, and take a deleted memory file's line out of the index.";

const TASK_LINES: Record<TaskChange, string> = {
  removed: "removed task",
  paused: "paused task",
  resumed: "resumed task",
  ended: "ended task",
};

/** The start of the last run that was shown this section, when its picture was taken, so an edit
 * made while it ran still reaches the next one. A private run is not shown it. */
const lastSeen = (ctx: RunContext): Effect.Effect<number | undefined, StoreError> =>
  Effect.map(
    ctx.runs(RUNS_SEARCHED),
    (runs) => runs.find((run) => run.status === "ok" && run.private !== true)?.startedAt,
  );

/** How the host words a removed document of its own namespaces, from the body it held. */
export type RemovedDocWords = Readonly<Record<string, (body: string, key: string) => string>>;

const changesSince = (ctx: RunContext, since: number, words: RemovedDocWords) =>
  Effect.gen(function* () {
    const [files, removals] = yield* Effect.all([
      ctx.files(),
      ctx.doc(OWNER_EDITS_NAMESPACE, REMOVALS_KEY),
    ]);
    const edited = files
      .filter((file) => file.provenance === "owner" && file.updatedAt >= since)
      .map((file) => `- wrote or edited your file ${file.path}`);
    const removed = Option.getOrElse(
      decodeRemovals(removals?.body ?? "[]"),
      (): ReadonlyArray<Removal> => [],
    )
      .filter((removal) => removal.at >= since)
      .map((removal) =>
        removal.task !== undefined
          ? `- ${TASK_LINES[removal.change ?? "removed"]} [${removal.task}]: ${removal.text}`
          : removal.file !== undefined
            ? `- deleted your file ${removal.file}`
            : removal.series !== undefined
              ? `- deleted series [${removal.series}] (${removal.text}) and all its points`
              : removal.doc !== undefined && words[removal.doc] !== undefined
                ? `- ${words[removal.doc]?.(removal.text, removal.key ?? "")}`
                : `- cleared ${removal.doc ?? "a note"}, which read: ${removal.text}`,
      );
    return [...edited, ...removed];
  });

/**
 * The owner edits what the bot keeps outside any run; this tells the next run what they changed,
 * so a deleted wish is not carried out from a stale note.
 */
export const ownerEdits = (
  options: { readonly removedDocs?: RemovedDocWords } = {},
): Capability => ({
  name: "owner-edits",
  recall: (ctx) =>
    Effect.gen(function* () {
      if (ctx.trigger.private) return [];
      const since = yield* lastSeen(ctx);
      if (since === undefined) return [];
      const lines = yield* changesSince(ctx, since, options.removedDocs ?? {});
      if (lines.length === 0) return [];
      return [
        { title: OWNER_EDITS_SECTION_TITLE, body: [...lines, OBEY].join("\n") },
      ] satisfies ReadonlyArray<Section>;
    }),
});
