import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import type { StoreError } from "../ports";
import type { Section } from "../types";
import { DREAM } from "./dreaming";
import { GOALS_KEY, GOALS_NAMESPACE, GOALS_SECTION_TITLE } from "./goals";
import { PROFILE_KEY, PROFILE_NAMESPACE, PROFILE_SECTION_TITLE } from "./memory";
import { parseSkill, SKILLS_NAMESPACE } from "./skills";

/** Where the host notes what the owner removed, since a deleted memory or doc leaves nothing to read. */
export const OWNER_EDITS_NAMESPACE = "owner-edits";
export const REMOVALS_KEY = "removed";
/** Removals the note keeps; older ones have been seen by a run long ago. */
export const MAX_REMOVALS_KEPT = 50;
export const OWNER_EDITS_SECTION_TITLE = "What your owner changed since your last run";

/** What the owner did to a task (a wake-up) on their screen. */
export const TASK_CHANGES = ["removed", "paused", "resumed", "ended"] as const;
export type TaskChange = (typeof TASK_CHANGES)[number];

/**
 * One removal as the host notes it: a memory by its id, a document by its namespace and key, or a
 * task by its id with what happened to it (`ended`: it ended with the memory it served).
 */
export const Removal = Schema.Struct({
  at: Schema.Finite,
  text: Schema.String,
  memory: Schema.optional(Schema.String),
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
  "These are their own edits on their screens: take them as their current wishes. Do not restore what they removed, define again a series they deleted, write again a file they deleted, or set again a task they removed or paused; if they still want it, they will say so. Cancel any wake-up that served a memory or followed a skill they deleted. A skill they edited is followed as it reads now.";

const TASK_LINES: Record<TaskChange, string> = {
  removed: "removed task",
  paused: "paused task",
  resumed: "resumed task",
  ended: "ended, with the memory it served, task",
};

const DOC_NAMES: Record<string, string> = {
  [GOALS_NAMESPACE]: `your goals ("${GOALS_SECTION_TITLE}")`,
  [PROFILE_NAMESPACE]: `your understanding of them ("${PROFILE_SECTION_TITLE}")`,
};

/**
 * The end of the last run that was shown this section: a private run hides memories, and a dream
 * starts from its own picture.
 */
const lastSeen = (ctx: RunContext): Effect.Effect<number | undefined, StoreError> =>
  Effect.map(
    ctx.runs(RUNS_SEARCHED),
    (runs) =>
      runs.find((run) => run.status === "ok" && run.private !== true && run.kind !== DREAM)
        ?.endedAt,
  );

/** How the host words a removed document of its own namespaces, from the body it held. */
export type RemovedDocWords = Readonly<Record<string, (body: string, key: string) => string>>;

const changesSince = (ctx: RunContext, since: number, words: RemovedDocWords) =>
  Effect.gen(function* () {
    const [memories, goals, profile, removals, skills] = yield* Effect.all([
      ctx.memories(),
      ctx.doc(GOALS_NAMESPACE, GOALS_KEY),
      ctx.doc(PROFILE_NAMESPACE, PROFILE_KEY),
      ctx.doc(OWNER_EDITS_NAMESPACE, REMOVALS_KEY),
      ctx.docs(SKILLS_NAMESPACE),
    ]);
    const edited = memories
      .filter((memory) => memory.provenance === "owner" && memory.updatedAt >= since)
      .map(
        (memory) =>
          `- ${memory.createdAt >= since ? "added" : "edited"} memory [${memory.id}]: ${memory.text}`,
      );
    const rewritten = [goals, profile]
      .filter((doc) => doc !== undefined && doc.provenance === "owner" && doc.updatedAt >= since)
      .map((doc) => `- rewrote ${DOC_NAMES[doc?.namespace ?? ""]}`);
    const skillEdits = skills
      .filter((doc) => doc.provenance === "owner" && doc.updatedAt >= since)
      .flatMap((doc) => {
        const skill = parseSkill(doc.body);
        if (skill === undefined) return [];
        const state = skill.enabled
          ? ""
          : "; it is disabled: do not follow it, and what follows it is paused until they enable it";
        return [
          `- ${doc.version === 1 ? "wrote" : "edited"} skill [${doc.key}] "${skill.name}"${state}`,
        ];
      });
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
              : removal.memory !== undefined
                ? `- deleted memory [${removal.memory}]: ${removal.text}`
                : removal.doc === SKILLS_NAMESPACE
                  ? `- deleted skill [${removal.key ?? ""}] "${parseSkill(removal.text)?.name ?? ""}"`
                  : removal.doc !== undefined && words[removal.doc] !== undefined
                    ? `- ${words[removal.doc]?.(removal.text, removal.key ?? "")}`
                    : `- cleared ${DOC_NAMES[removal.doc ?? ""] ?? removal.doc}, which read: ${removal.text}`,
      );
    return [...edited, ...rewritten, ...skillEdits, ...removed];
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
