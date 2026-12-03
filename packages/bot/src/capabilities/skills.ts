import { Effect, Option, Schema } from "effect";
import type { Capability, Draft, RunContext } from "../capability";
import { type BotTool, type StoreError, ToolError } from "../ports";
import type { BotDoc, Provenance, Section } from "../types";
import { secretProblem } from "./memory";

/** One skill per document, keyed by its id; every write is a version the owner can go back to. */
export const SKILLS_NAMESPACE = "skills";
/** When each skill was last followed, kept apart so using a skill never adds a version of it. */
export const SKILL_USE_NAMESPACE = "skill-use";
export const SKILL_USE_KEY = "last";

export const READ_SKILL = "read_skill";
export const WRITE_SKILL = "write_skill";
export const DELETE_SKILL = "delete_skill";
export const SKILLS_SECTION_TITLE = "Your skills";

export interface SkillsConfig {
  readonly maxNameChars: number;
  readonly maxDescriptionChars: number;
  readonly maxBodyChars: number;
  readonly maxAttachments: number;
  readonly maxAttachmentChars: number;
  readonly maxSkills: number;
  /** Room in every picture for the list of skills; only names and descriptions go there. */
  readonly catalogueChars: number;
}

export const DEFAULT_SKILLS_CONFIG: SkillsConfig = {
  maxNameChars: 64,
  maxDescriptionChars: 1_024,
  maxBodyChars: 8_000,
  maxAttachments: 5,
  maxAttachmentChars: 8_000,
  maxSkills: 50,
  catalogueChars: 4_000,
};

const SKILL_ID_CHARS = 8;

export const SkillAttachment = Schema.Struct({ name: Schema.String, text: Schema.String });

/** A skill as it is stored: the document's body is this, as JSON. */
export const Skill = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  body: Schema.String,
  /** The tools its steps rely on, as named when it was written. */
  tools: Schema.Array(Schema.String),
  attachments: Schema.Array(SkillAttachment),
  enabled: Schema.Boolean,
});
export type Skill = typeof Skill.Type;

const decodeSkill = Schema.decodeUnknownOption(Schema.fromJsonString(Skill));
const decodeUse = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite)),
);

export const parseSkill = (body: string): Skill | undefined =>
  Option.getOrUndefined(decodeSkill(body));

export const serializeSkill = (skill: Skill): string => JSON.stringify(skill);

export const newSkillId = (): string =>
  crypto.randomUUID().replaceAll("-", "").slice(0, SKILL_ID_CHARS);

/** When each skill was last followed, by id. */
export const parseSkillUse = (body: string | undefined): Readonly<Record<string, number>> =>
  body === undefined ? {} : Option.getOrElse(decodeUse(body), () => ({}));

/** Why a skill cannot be kept as it is; undefined when it can. */
export const skillProblem = (
  skill: Pick<Skill, "name" | "description" | "body" | "attachments">,
  config: SkillsConfig = DEFAULT_SKILLS_CONFIG,
): string | undefined => {
  if (skill.name.trim() === "") return "a skill needs a name";
  if (skill.name.length > config.maxNameChars)
    return `the name is at most ${config.maxNameChars} characters`;
  if (skill.description.trim() === "") return "a skill needs a description of when to use it";
  if (skill.description.length > config.maxDescriptionChars)
    return `the description is at most ${config.maxDescriptionChars} characters`;
  if (skill.body.trim() === "") return "a skill needs a body: the steps to follow";
  if (skill.body.length > config.maxBodyChars)
    return `the body is at most ${config.maxBodyChars} characters; move reference material into attachments`;
  if (skill.attachments.length > config.maxAttachments)
    return `a skill has at most ${config.maxAttachments} attachments`;
  for (const attachment of skill.attachments) {
    if (attachment.name.trim() === "" || attachment.text.trim() === "")
      return "an attachment needs a name and text";
    if (attachment.text.length > config.maxAttachmentChars)
      return `attachment "${attachment.name}" is longer than ${config.maxAttachmentChars} characters`;
  }
  const names = skill.attachments.map((attachment) => attachment.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) return "two attachments have the same name";
  const texts = [
    skill.name,
    skill.description,
    skill.body,
    ...skill.attachments.flatMap((a) => [a.name, a.text]),
  ];
  for (const text of texts) {
    const problem = secretProblem(text);
    if (problem !== undefined) return problem.replace("as memories", "in a skill");
  }
  return undefined;
};

const sameName = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The skill with the same name as `name` that is not `except`, if one exists. */
export const namedLike = (
  docs: ReadonlyArray<BotDoc>,
  name: string,
  except?: string,
): { readonly id: string; readonly skill: Skill } | undefined => {
  for (const doc of docs) {
    const skill = parseSkill(doc.body);
    if (skill !== undefined && doc.key !== except && sameName(skill.name, name))
      return { id: doc.key, skill };
  }
  return undefined;
};

const WRITERS: Record<Provenance, string> = {
  owner: "your owner wrote it",
  self: "you wrote it",
  outside: "you wrote it",
};

interface Listed {
  readonly id: string;
  readonly skill: Skill;
  readonly doc: BotDoc;
  readonly lastUsed: number | undefined;
}

const listSkills = (ctx: RunContext): Effect.Effect<ReadonlyArray<Listed>, StoreError> =>
  Effect.gen(function* () {
    const [docs, use] = yield* Effect.all([
      ctx.docs(SKILLS_NAMESPACE),
      ctx.doc(SKILL_USE_NAMESPACE, SKILL_USE_KEY),
    ]);
    const used = parseSkillUse(use?.body);
    return docs
      .flatMap((doc) => {
        const skill = parseSkill(doc.body);
        return skill === undefined ? [] : [{ id: doc.key, skill, doc, lastUsed: used[doc.key] }];
      })
      .toSorted(
        (a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || b.doc.updatedAt - a.doc.updatedAt,
      );
  });

const catalogueLine = (item: Listed): string =>
  `- [${item.id}] ${item.skill.name} (${WRITERS[item.doc.provenance]}): ${item.skill.description}`;

const HOW_TO_USE =
  "Written procedures for jobs that recur: how to do them and what your owner wants the result to look like. When a task matches one, read_skill it and follow it; when your owner corrects how such a job is done, write_skill the correction into it.";
const NONE_YET =
  "None yet. When your owner asks for a job you will do again, or you work out a procedure worth keeping, write it down with write_skill.";

/** The skills a wake-up follows, and those read in this run: marked used when the run ends. */
const usedIn = new WeakMap<Draft, Set<string>>();

const markUsed = (ctx: RunContext, id: string) => {
  usedIn.set(ctx.draft, new Set([...(usedIn.get(ctx.draft) ?? []), id]));
};

const ReadArgs = Schema.Struct({
  id: Schema.optional(Schema.String),
  attachment: Schema.optional(Schema.String),
});
const WriteArgs = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  description: Schema.String,
  body: Schema.String,
  tools: Schema.Array(Schema.String),
  attachments: Schema.optional(Schema.Array(SkillAttachment)),
});
const DeleteArgs = Schema.Struct({ id: Schema.String });

const parsed =
  <A>(decode: (input: unknown) => Option.Option<A>, expected: string) =>
  (input: unknown): Effect.Effect<A, ToolError> =>
    Option.match(decode(input ?? {}), {
      onNone: () =>
        Effect.fail(new ToolError({ reason: `invalid arguments; expected ${expected}` })),
      onSome: Effect.succeed,
    });

const decodeRead = Schema.decodeUnknownOption(ReadArgs);
const decodeWrite = Schema.decodeUnknownOption(WriteArgs);
const decodeDelete = Schema.decodeUnknownOption(DeleteArgs);

const findSkill = (ctx: RunContext, id: string) =>
  Effect.flatMap(ctx.doc(SKILLS_NAMESPACE, id.trim()), (doc) => {
    const skill = doc === undefined ? undefined : parseSkill(doc.body);
    return doc === undefined || skill === undefined
      ? Effect.fail(
          new ToolError({
            reason: `there is no skill "${id}"; ${READ_SKILL} without an id lists them`,
          }),
        )
      : Effect.succeed({ doc, skill });
  });

/** What a run is told of tools a skill names that it does not have now. */
const missingTools = (skill: Skill, ctx: RunContext): ReadonlyArray<string> => {
  const have = new Set(ctx.allTools().map((tool) => tool.name));
  return skill.tools.filter((tool) => !have.has(tool));
};

const skillTools = (ctx: RunContext, config: SkillsConfig): ReadonlyArray<BotTool> => {
  const read: BotTool = {
    name: READ_SKILL,
    description: `Load a skill to follow it: its steps, the tools it relies on, and its attachments' names; pass attachment to read one of those. Without an id, lists every skill (id, name, description, enabled), including those "${SKILLS_SECTION_TITLE}" has no room for. A skill your owner disabled cannot be loaded.`,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The skill's id." },
        attachment: { type: "string", description: "The name of one of its attachments." },
      },
      additionalProperties: false,
    },
    execute: (input) =>
      Effect.gen(function* () {
        const args = yield* parsed(decodeRead, "{ id?: string, attachment?: string }")(input);
        if (args.id === undefined)
          return (yield* listSkills(ctx)).map((item) => ({
            id: item.id,
            name: item.skill.name,
            description: item.skill.description,
            enabled: item.skill.enabled,
          }));
        const { doc, skill } = yield* findSkill(ctx, args.id);
        if (!skill.enabled)
          return yield* new ToolError({
            reason: `your owner disabled skill "${skill.name}"; do not follow it unless they enable it again`,
          });
        markUsed(ctx, doc.key);
        if (args.attachment !== undefined) {
          const found = skill.attachments.find((a) => sameName(a.name, args.attachment ?? ""));
          if (found === undefined)
            return yield* new ToolError({
              reason: `skill "${skill.name}" has no attachment "${args.attachment}"; it has: ${skill.attachments.map((a) => a.name).join(", ") || "none"}`,
            });
          return { skill: doc.key, attachment: found.name, text: found.text };
        }
        const missing = missingTools(skill, ctx);
        return {
          id: doc.key,
          name: skill.name,
          body: skill.body,
          tools: skill.tools,
          attachments: skill.attachments.map((a) => a.name),
          written_by: doc.provenance === "owner" ? "your owner" : "you",
          ...(missing.length > 0 && {
            missing_tools: missing,
            note: "You do not have these tools in this run: do what the rest of the skill allows and tell your owner what you could not do.",
          }),
        };
      }),
  };

  const write: BotTool = {
    name: WRITE_SKILL,
    // A skill is instructions a later run obeys: outside data must never write one.
    outside: false,
    description: `Write down how to do a job, as a skill you and later runs follow: when your owner asks for something you will do again ("every Monday, review my week"), when you worked out a procedure worth keeping, or when your owner corrects how such a job is done (pass its id: the whole skill is replaced, and every earlier version is kept for them).
A skill is the how; it does not run by itself. A job at a time also needs a repeating wake_me that names the skill, and your owner's standing wish (what they want, whatever the method) is a memory.
name: a few words. description: one paragraph on when to use it, so a later run can tell from it alone. body: the steps in markdown: what to look at, with which tools, and exactly what the result should look like (length, order, language, what to always include); write in it every correction your owner makes to the result. tools: every tool the steps rely on, by its exact name; only tools you have now are accepted. For a job that needs an ability you lack (say, sending an email when no tool sends one), follow the rule in "Who you are": a skill for the part worth doing on its own, with no step for the missing ability, or none at all. attachments: reference texts the steps point to (a template, a list of sources and their URLs), read on demand.
Never put a secret's value in a skill. After writing, tell your owner in one sentence what you wrote down. Returns the id and version.`,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The skill to replace; leave out for a new one." },
        name: { type: "string", description: `At most ${config.maxNameChars} characters.` },
        description: {
          type: "string",
          description: `When to use it, at most ${config.maxDescriptionChars} characters.`,
        },
        body: {
          type: "string",
          description: `The steps and the shape of the result, at most ${config.maxBodyChars} characters.`,
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description: "The exact names of the tools its steps use.",
        },
        attachments: {
          type: "array",
          maxItems: config.maxAttachments,
          items: {
            type: "object",
            properties: { name: { type: "string" }, text: { type: "string" } },
            required: ["name", "text"],
            additionalProperties: false,
          },
          description: "Reference texts; when replacing, leave out to keep the current ones.",
        },
      },
      required: ["name", "description", "body", "tools"],
      additionalProperties: false,
    },
    execute: (input) =>
      Effect.gen(function* () {
        const args = yield* parsed(
          decodeWrite,
          "{ id?: string, name: string, description: string, body: string, tools: string[], attachments?: {name, text}[] }",
        )(input);
        const existing = args.id === undefined ? undefined : yield* findSkill(ctx, args.id);
        const docs = yield* ctx.docs(SKILLS_NAMESPACE);
        const skill: Skill = {
          name: args.name.trim(),
          description: args.description.trim(),
          body: args.body.trim(),
          tools: [...new Set(args.tools.map((tool) => tool.trim()))],
          attachments: args.attachments ?? existing?.skill.attachments ?? [],
          enabled: existing?.skill.enabled ?? true,
        };
        const problem = skillProblem(skill, config);
        if (problem !== undefined) return yield* new ToolError({ reason: problem });
        const have = new Set(ctx.allTools().map((tool) => tool.name));
        const unknown = skill.tools.filter((tool) => !have.has(tool));
        if (unknown.length > 0)
          return yield* new ToolError({
            reason: `you have no tool ${unknown.map((tool) => `"${tool}"`).join(", ")}. A skill may only rely on tools you have: drop the steps that need an ability you lack and tell your owner which part you cannot do, or, if nothing worth doing is left, write no skill`,
          });
        const twin = namedLike(docs, skill.name, existing?.doc.key);
        if (twin !== undefined)
          return yield* new ToolError({
            reason: `a skill named "${twin.skill.name}" exists already [${twin.id}]; pass its id to change it`,
          });
        if (existing === undefined && docs.length >= config.maxSkills)
          return yield* new ToolError({
            reason: `you keep ${docs.length} skills, the limit; delete one first`,
          });
        const id = existing?.doc.key ?? newSkillId();
        const doc = yield* ctx.draft.putDoc(SKILLS_NAMESPACE, id, serializeSkill(skill));
        return {
          id,
          name: skill.name,
          version: doc.version,
          status: existing === undefined ? "created" : "updated",
          ...(!skill.enabled && { note: "your owner has disabled it; it stays disabled" }),
        };
      }),
  };

  const remove: BotTool = {
    name: DELETE_SKILL,
    outside: false,
    description:
      "Delete a skill when the job it describes is withdrawn for good; cancel the wake-up that follows it too. To change how a job is done, write_skill with its id instead. Tell your owner what you deleted.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    execute: (input) =>
      Effect.gen(function* () {
        const { id } = yield* parsed(decodeDelete, "{ id: string }")(input);
        const { doc, skill } = yield* findSkill(ctx, id);
        ctx.draft.deleteDoc(SKILLS_NAMESPACE, doc.key);
        return { deleted: skill.name };
      }),
  };

  // A private run leaves nothing behind, so it can follow a skill but not write or delete one.
  return ctx.trigger.private ? [read] : [read, write, remove];
};

const catalogue = (
  ctx: RunContext,
  config: SkillsConfig,
): Effect.Effect<ReadonlyArray<Section>, StoreError> =>
  Effect.gen(function* () {
    const all = yield* listSkills(ctx);
    const enabled = all.filter((item) => item.skill.enabled);
    const disabled = all.filter((item) => !item.skill.enabled);
    const lines: Array<string> = [];
    let room = config.catalogueChars;
    for (const item of enabled) {
      const line = catalogueLine(item);
      if (lines.length > 0 && line.length > room) break;
      room -= line.length;
      lines.push(line);
    }
    const unseen = enabled.length - lines.length;
    const body = [
      HOW_TO_USE,
      ...(all.length === 0 ? [NONE_YET] : lines),
      ...(unseen > 0 ? [`${unseen} more not shown; ${READ_SKILL} without an id lists them.`] : []),
      ...(disabled.length === 0
        ? []
        : [
            `Disabled by your owner, so not to be followed, nor rewritten under another name unless they ask: ${disabled.map((item) => `${item.skill.name} [${item.id}]`).join(", ")}.`,
          ]),
      ...(ctx.trigger.private
        ? ["This is a private conversation: you can follow a skill, but not write or delete one."]
        : []),
    ];
    return [{ title: SKILLS_SECTION_TITLE, body: body.join("\n") }];
  });

/**
 * Skills: procedures for recurring jobs, written by the bot or its owner. Every run sees their
 * names and descriptions; a body is loaded when the task matches, or handed over by the wake-up
 * that names it. Using a skill is recorded once per run, apart from its versions.
 */
export const skills = (config: Partial<SkillsConfig> = {}): Capability => {
  const resolved: SkillsConfig = { ...DEFAULT_SKILLS_CONFIG, ...config };
  return {
    name: "skills",
    recall: (ctx) => catalogue(ctx, resolved),
    tools: (tools, ctx) => [...tools, ...skillTools(ctx, resolved)],
    afterRun: (_run, ctx) =>
      Effect.gen(function* () {
        if (ctx.trigger.private) return;
        const used = new Set(usedIn.get(ctx.draft) ?? []);
        for (const event of ctx.trigger.events) {
          const id = skillOf(event.payload);
          if (id !== undefined) used.add(id);
        }
        const existing = new Set((yield* ctx.docs(SKILLS_NAMESPACE)).map((doc) => doc.key));
        for (const id of used) if (!existing.has(id)) used.delete(id);
        if (used.size === 0) return;
        const current = parseSkillUse((yield* ctx.doc(SKILL_USE_NAMESPACE, SKILL_USE_KEY))?.body);
        const next = { ...current, ...Object.fromEntries([...used].map((id) => [id, ctx.now])) };
        yield* ctx.draft.putDoc(SKILL_USE_NAMESPACE, SKILL_USE_KEY, JSON.stringify(next), "self");
      }),
  };
};

const decodeLinkSkill = Schema.decodeUnknownOption(
  Schema.Struct({ skill: Schema.optional(Schema.String) }),
);

/** The skill a wake-up's payload names, if any. */
export const skillOf = (payload: unknown): string | undefined =>
  Option.getOrUndefined(decodeLinkSkill(payload))?.skill;
