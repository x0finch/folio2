import {
  DEFAULT_SKILLS_CONFIG,
  MAX_REMOVALS_KEPT,
  namedLike,
  newSkillId,
  OWNER_EDITS_NAMESPACE,
  parseSkill,
  parseSkillUse,
  REMOVALS_KEY,
  SKILL_USE_KEY,
  SKILL_USE_NAMESPACE,
  SKILLS_NAMESPACE,
  type Skill,
  serializeSkill,
  skillProblem,
} from "@folio/bot/capabilities";
import { Database, InvalidInput } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// The owner's hand on the assistant's skills: read, write, enable or disable, delete, and go back to
// an earlier version. Every write is the owner's own and a new version, so the next run reads it.

const REMOVAL_NOTE = {
  namespace: OWNER_EDITS_NAMESPACE,
  key: REMOVALS_KEY,
  keep: MAX_REMOVALS_KEPT,
};

const SkillId = z.string().trim().min(1).max(64);

type Writer = "owner" | "bot";
const writerOf = (provenance: string): Writer => (provenance === "owner" ? "owner" : "bot");

const notFound = () => new InvalidInput({ what: "skill", why: "not found" });

const current = (id: string) =>
  Effect.gen(function* () {
    const doc = yield* (yield* Database).assistant.doc(SKILLS_NAMESPACE, id);
    const skill = doc === undefined ? undefined : parseSkill(doc.body);
    if (doc === undefined || skill === undefined) return yield* notFound();
    return { doc, skill };
  });

/** Writes the owner's version of a skill, after the checks the assistant's own writes pass. */
const putSkill = (id: string, skill: Skill) =>
  Effect.gen(function* () {
    const problem = skillProblem(skill);
    if (problem !== undefined)
      return yield* new InvalidInput({
        what: "skill",
        why: problem,
        ...(problem.includes("secret") && { code: "secret" }),
      });
    const store = (yield* Database).assistant;
    const twin = namedLike(yield* store.docs(SKILLS_NAMESPACE), skill.name, id);
    if (twin !== undefined)
      return yield* new InvalidInput({
        what: "skill",
        why: "a skill with that name exists",
        code: "duplicateName",
        params: { name: twin.skill.name },
      });
    yield* store.putOwnDoc(SKILLS_NAMESPACE, id, serializeSkill(skill));
    return { id };
  });

/** Every skill, newest first, with who last wrote it and when the assistant last followed it. */
export const handleGetSkills = serverFn("getSkills")(function* () {
  const store = (yield* Database).assistant;
  const [docs, use] = yield* Effect.all([
    store.docs(SKILLS_NAMESPACE),
    store.doc(SKILL_USE_NAMESPACE, SKILL_USE_KEY),
  ]);
  const used = parseSkillUse(use?.body);
  return docs
    .flatMap((doc) => {
      const skill = parseSkill(doc.body);
      if (skill === undefined) return [];
      return [
        {
          id: doc.key,
          name: skill.name,
          description: skill.description,
          body: skill.body,
          tools: skill.tools,
          attachments: skill.attachments.map((attachment) => attachment.name),
          enabled: skill.enabled,
          writtenBy: writerOf(doc.provenance),
          version: doc.version,
          updatedAt: doc.updatedAt,
          lastUsedAt: used[doc.key] ?? null,
        },
      ];
    })
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
});

export const SkillIdInput = z.object({ id: SkillId });

/** Earlier versions, newest first: what the owner can go back to. */
export const handleGetSkillVersions = serverFn("getSkillVersions")(function* (
  data: z.infer<typeof SkillIdInput>,
) {
  const history = yield* (yield* Database).assistant.docHistory(SKILLS_NAMESPACE, data.id);
  return history
    .flatMap((doc) => {
      const skill = parseSkill(doc.body);
      return skill === undefined
        ? []
        : [
            {
              version: doc.version,
              name: skill.name,
              description: skill.description,
              body: skill.body,
              writtenBy: writerOf(doc.provenance),
              updatedAt: doc.updatedAt,
            },
          ];
    })
    .toReversed();
});

export const SaveSkillInput = z.object({
  id: SkillId.optional(),
  name: z.string().trim().min(1).max(DEFAULT_SKILLS_CONFIG.maxNameChars),
  description: z.string().trim().min(1).max(DEFAULT_SKILLS_CONFIG.maxDescriptionChars),
  body: z.string().trim().min(1).max(DEFAULT_SKILLS_CONFIG.maxBodyChars),
});

/** A new skill, or the owner's rewrite of one; its tools, attachments and state stay as they were. */
export const handleSaveSkill = serverFn("saveSkill")(function* (
  data: z.infer<typeof SaveSkillInput>,
) {
  const existing = data.id === undefined ? undefined : (yield* current(data.id)).skill;
  return yield* putSkill(data.id ?? newSkillId(), {
    name: data.name,
    description: data.description,
    body: data.body,
    tools: existing?.tools ?? [],
    attachments: existing?.attachments ?? [],
    enabled: existing?.enabled ?? true,
  });
});

export const SetSkillEnabledInput = z.object({ id: SkillId, enabled: z.boolean() });

export const handleSetSkillEnabled = serverFn("setSkillEnabled")(function* (
  data: z.infer<typeof SetSkillEnabledInput>,
) {
  const { skill } = yield* current(data.id);
  if (skill.enabled === data.enabled) return { id: data.id };
  return yield* putSkill(data.id, { ...skill, enabled: data.enabled });
});

export const RestoreSkillInput = z.object({ id: SkillId, version: z.number().int().positive() });

/** An earlier version's text as the newest version; whether it is enabled stays as it is now. */
export const handleRestoreSkill = serverFn("restoreSkill")(function* (
  data: z.infer<typeof RestoreSkillInput>,
) {
  const { skill: now } = yield* current(data.id);
  const history = yield* (yield* Database).assistant.docHistory(SKILLS_NAMESPACE, data.id);
  const old = history.find((doc) => doc.version === data.version);
  const restored = old === undefined ? undefined : parseSkill(old.body);
  if (restored === undefined) return yield* notFound();
  return yield* putSkill(data.id, { ...restored, enabled: now.enabled });
});

/** Deleted for good, and noted so the next run stops what followed it. */
export const handleDeleteSkill = serverFn("deleteSkill")(function* (
  data: z.infer<typeof SkillIdInput>,
) {
  yield* current(data.id);
  yield* (yield* Database).assistant.putOwnDoc(SKILLS_NAMESPACE, data.id, "", REMOVAL_NOTE);
  return { id: data.id };
});
