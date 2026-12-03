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

/** One removal as the host notes it: a memory by its id, or a document by its namespace and key. */
export const Removal = Schema.Struct({
  at: Schema.Finite,
  text: Schema.String,
  memory: Schema.optional(Schema.String),
  doc: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
});
export type Removal = typeof Removal.Type;

const decodeRemovals = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Removal)));

/** How many recent runs are searched for the last one that showed the brain its picture. */
const RUNS_SEARCHED = 20;

const OBEY =
  "These are their own edits on the memory screen: take them as their current wishes. Do not restore what they removed, and cancel any wake-up that served a memory or followed a skill they deleted. A skill they edited is followed as it reads now.";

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

const changesSince = (ctx: RunContext, since: number) =>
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
        removal.memory !== undefined
          ? `- deleted memory [${removal.memory}]: ${removal.text}`
          : removal.doc === SKILLS_NAMESPACE
            ? `- deleted skill [${removal.key ?? ""}] "${parseSkill(removal.text)?.name ?? ""}"`
            : `- cleared ${DOC_NAMES[removal.doc ?? ""] ?? removal.doc}, which read: ${removal.text}`,
      );
    return [...edited, ...rewritten, ...skillEdits, ...removed];
  });

/**
 * The owner edits what the bot keeps outside any run; this tells the next run what they changed,
 * so a deleted wish is not carried out from a stale note.
 */
export const ownerEdits = (): Capability => ({
  name: "owner-edits",
  recall: (ctx) =>
    Effect.gen(function* () {
      if (ctx.trigger.private) return [];
      const since = yield* lastSeen(ctx);
      if (since === undefined) return [];
      const lines = yield* changesSince(ctx, since);
      if (lines.length === 0) return [];
      return [
        { title: OWNER_EDITS_SECTION_TITLE, body: [...lines, OBEY].join("\n") },
      ] satisfies ReadonlyArray<Section>;
    }),
});
