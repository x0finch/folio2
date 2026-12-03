import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import { type BotTool, type StoreError, ToolError } from "../ports";
import { byImportance } from "../query";
import {
  type BotMemory,
  MAX_IMPORTANCE,
  MESSAGE,
  type MemorySource,
  MIN_IMPORTANCE,
  type Section,
} from "../types";
import { type LocalTime, MS_PER_DAY, makeLocalTime } from "./local-time";

export const REMEMBER = "remember";
export const FORGET = "forget";
export const SEARCH_MEMORIES = "search_memories";

/** The bot's standing portrait of its owner: written by the dream and by the owner, never by a run. */
export const PROFILE_NAMESPACE = "profile";
export const PROFILE_KEY = "owner";

export const MEMORY_SECTION_TITLE = "What you remember";
export const PROFILE_SECTION_TITLE = "Your understanding of your owner";
export const PRIVATE_SECTION_TITLE = "Private conversation";
/** Says when, not what: the bot's own rewrite outside such a run clears it. */
export const OUTSIDE_MEMORY_LABEL = "written while handling outside data";

export const DEFAULT_IMPORTANCE = 3;
/** From this importance up a memory is in every picture, as far as the room allows. */
export const DEFAULT_CORE_MIN_IMPORTANCE = 4;

export interface MemoryConfig {
  /** One memory is one fact; longer text is refused with advice to split it. */
  readonly maxChars: number;
  readonly maxMemories: number;
  readonly profileMaxChars: number;
  readonly coreMinImportance: number;
  /** Room in every picture for the most important memories. */
  readonly coreChars: number;
  /** Room in every picture for the memories that match what woke the run. */
  readonly relevantChars: number;
  readonly relevantCount: number;
  readonly searchResults: number;
  /** IANA zone the dates shown to the brain, and a bare `until` date, are read in. */
  readonly timeZone: string;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  maxChars: 500,
  maxMemories: 500,
  profileMaxChars: 3_000,
  coreMinImportance: DEFAULT_CORE_MIN_IMPORTANCE,
  coreChars: 3_000,
  relevantChars: 2_000,
  relevantCount: 8,
  searchResults: 20,
  timeZone: "UTC",
};

/** How much of what woke the run is used to find related memories. */
const ABOUT_MAX_CHARS = 1_000;
const NOON_UTC = "T12:00:00Z";
const HALF_DAY_MS = MS_PER_DAY / 2;
const NEVER = "never";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ENDS_WITH_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

// What a secret looks like, by shape rather than by name: key material and credentials. Each
// pattern's last group, when it has one, is the secret itself; otherwise the whole match is.
// Addresses, tx hashes and xpubs are public and the owner discusses them: 0x-hex, bech32 and pure
// base58 values are never secrets by shape alone, only when a secret's name stands before them.
const PUBLIC_VALUE = "0x[0-9a-f]{40}(?![0-9a-z])|(?:bc1|tb1)|[xyzt]pub";
const SECRET_SHAPES: ReadonlyArray<RegExp> = [
  // Bare long hex: key material, unless named as a transaction or hash just before it.
  /(?<![0-9a-z])(?<!\b(?:tx|txid|txn|hash|transaction)\b[^\n]{0,24})(?<!(?:交易|哈希)[^\n]{0,24})(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![0-9a-z])/dgi,
  // Base64-like: a character base58 lacks keeps addresses out; mixed case and digits keep words out.
  /(?<![\w+/=-])(?<!(?:https?:\/\/|www\.)\S*)(?!0x)(?=[\w+/-]*[0OIl+/_=-])(?=(?:[a-z\d+/_-]*[A-Z]){2})(?=(?:[A-Z\d+/_-]*[a-z]){2})(?=(?:[A-Za-z+/_-]*\d){3})[\w+/-]{24,}=*(?![\w+/=-])/dg,
  // A secret's bare name, then `=`, `:` or a space, then a value with a digit and a letter.
  new RegExp(
    String.raw`(?<![A-Za-z0-9_])(?:api[ _-]?key|apikey|secret|token|key|password|passphrase|passwd|pwd|密钥|密码|口令|私钥|令牌)(?![A-Za-z])\s*(?:[=:：]|is\b|是|为)?\s*((?!${PUBLIC_VALUE})(?=[^\s,;&'"]*\d)(?=[^\s,;&'"]*[A-Za-z])[^\s,;&'"]{6,})`,
    "dgi",
  ),
  /\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{50,}/dg,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj|or)?[-_]?[A-Za-z0-9_-]{16,}/dg,
  /\b(?:ghp|gho|ghu|ghs|github_pat|xox[abprs]|AKIA|ASIA)[A-Za-z0-9_-]{12,}/dg,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/dg,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/dg,
  /(?:\bpassword|\bpassphrase|\bpasscode|\bapi[ _-]?key|\bsecret[ _-]?key|\baccess[ _-]?token|\bauth[ _-]?token|密码|口令|私钥|助记词|密钥)\s*(?:is|was|=|:|：|是|为)\s*((?=\S*\d)\S{4,}|\S{8,})/dgi,
  // A long token a few words after a word that names a secret: "and secret s3cr3t…".
  /\b(?:api[ _-]?secret|secret(?:[ _-]?key)?|private[ _-]?key|api[ _-]?key|access[ _-]?token|auth[ _-]?token|bearer)\b[^\n]{0,40}?((?<![\w/+=-])(?!0x[0-9a-f]{40}\b|(?:bc1|tb1)|[xyzt]pub)(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{16,})/dgi,
];
// BIP-39 words are 3 to 8 letters: a run of 12 to 24 of them is a seed phrase.
const SEED_WORDS = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/dg;
const ONLY_SEED_WORDS = /^(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}$/;
const SEED_CONTEXT = /seed|mnemonic|recovery phrase|secret phrase|助记词|种子/i;

/** What a removed secret leaves in a text, so whoever reads it knows something was there. */
export const SECRET_REMOVED = "[secret removed]";

/** Where the secrets in a text are, as [start, end) spans in order, never overlapping. */
const secretSpans = (text: string): ReadonlyArray<readonly [number, number]> => {
  const shapes =
    ONLY_SEED_WORDS.test(text.trim()) || SEED_CONTEXT.test(text)
      ? [...SECRET_SHAPES, SEED_WORDS]
      : SECRET_SHAPES;
  const found: Array<readonly [number, number]> = [];
  for (const shape of shapes) {
    for (const match of text.matchAll(shape)) {
      const span = match.indices?.at(-1) ?? match.indices?.[0];
      if (span !== undefined) found.push([span[0], span[1]]);
    }
  }
  const merged: Array<readonly [number, number]> = [];
  for (const [start, end] of found.toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1])
      merged[merged.length - 1] = [last[0], Math.max(last[1], end)];
    else merged.push([start, end]);
  }
  return merged;
};

/**
 * The text with every secret the check recognises replaced by `SECRET_REMOVED`, and how many were;
 * what a person pastes is cleaned this way before anything stores it.
 */
export const redactSecrets = (
  text: string,
): { readonly text: string; readonly removed: number } => {
  const spans = secretSpans(text);
  let redacted = text;
  for (const [start, end] of spans.toReversed())
    redacted = `${redacted.slice(0, start)}${SECRET_REMOVED}${redacted.slice(end)}`;
  return { text: redacted, removed: spans.length };
};

/** Why a text must not be kept because it holds a secret; undefined when it is safe to keep. */
export const secretProblem = (text: string): string | undefined =>
  secretSpans(text).length > 0
    ? "this looks like a secret (a key, a password, a token or a seed phrase); secrets are never kept as memories. Keep at most that one exists, never its value"
    : undefined;

/** Why a memory's text cannot be kept as it is; undefined when it can. */
export const memoryTextProblem = (text: string, config: MemoryConfig): string | undefined => {
  if (text.trim() === "") return "a memory needs text";
  if (text.length > config.maxChars)
    return `the memory is ${text.length} characters; keep one fact in at most ${config.maxChars}, and split the rest into separate memories`;
  return secretProblem(text);
};

export const importanceProblem = (importance: number): string | undefined =>
  Number.isInteger(importance) && importance >= MIN_IMPORTANCE && importance <= MAX_IMPORTANCE
    ? undefined
    : `importance is a whole number from ${MIN_IMPORTANCE} to ${MAX_IMPORTANCE}`;

/** The last moment of that local day, for a date given without a time: it reads as that day. */
export const endOfLocalDay = (date: string, local: LocalTime): number => {
  let probe = Date.parse(`${date}${NOON_UTC}`);
  // Zones far east of UTC are already on the next day at noon UTC.
  if (local.dateKey(probe) > date) probe -= HALF_DAY_MS;
  return probe + local.msUntilNextMidnight(probe) - 1;
};

/**
 * When an `until` ends: a date is the end of that day in the owner's zone, a time must carry its
 * offset, and "never" makes the memory permanent. A string is the reason it cannot be read.
 */
export const parseUntil = (
  until: string,
  now: number,
  local: LocalTime,
): { readonly expiresAt: number | undefined } | string => {
  const value = until.trim();
  if (value.toLowerCase() === NEVER) return { expiresAt: undefined };
  const expiresAt = DATE_ONLY.test(value)
    ? endOfLocalDay(value, local)
    : ENDS_WITH_OFFSET.test(value)
      ? Date.parse(value)
      : Number.NaN;
  if (Number.isNaN(expiresAt))
    return `"${value}" is not a date (YYYY-MM-DD), a time with a zone offset, or "${NEVER}"`;
  if (expiresAt <= now) return `"${value}" has already passed`;
  return { expiresAt };
};

/**
 * A moment the brain names: "now", a date (the end of that day in the owner's zone: its close), or
 * a time with a zone offset. A string is the reason it cannot be read.
 */
export const parseInstant = (text: string, now: number, local: LocalTime): number | string => {
  const value = text.trim();
  if (value.toLowerCase() === "now") return now;
  const at = DATE_ONLY.test(value)
    ? endOfLocalDay(value, local)
    : ENDS_WITH_OFFSET.test(value)
      ? Date.parse(value)
      : Number.NaN;
  if (Number.isNaN(at))
    return `"${value}" is not "now", a date (YYYY-MM-DD) or a time with a zone offset (Z or +08:00)`;
  return at;
};

const SOURCE_WORDS: Record<MemorySource, string> = {
  owner: "your owner told you",
  bot: "you gathered it",
  manual: "your owner wrote it",
};

/** What the brain reads about one memory, on one line. */
const describeMemory = (memory: BotMemory, local: LocalTime): string => {
  const until = memory.expiresAt === undefined ? "" : `; until ${local.format(memory.expiresAt)}`;
  const outside = memory.provenance === "outside" ? `; ${OUTSIDE_MEMORY_LABEL}` : "";
  return `- [${memory.id}] ${memory.text} (importance ${memory.importance}${until}; ${SOURCE_WORDS[memory.source]}${outside})`;
};

const asResult = (memory: BotMemory, local: LocalTime) => ({
  id: memory.id,
  text: memory.text,
  importance: memory.importance,
  until: memory.expiresAt === undefined ? NEVER : local.format(memory.expiresAt),
  source: memory.source,
  ...(memory.provenance === "outside" && { label: OUTSIDE_MEMORY_LABEL }),
});

/** Whole lines while they fit; the first always, so one long memory never empties a list. */
const fitting = (
  memories: ReadonlyArray<BotMemory>,
  chars: number,
  count: number,
  local: LocalTime,
): ReadonlyArray<BotMemory> => {
  const kept: Array<BotMemory> = [];
  let room = chars;
  for (const memory of memories) {
    if (kept.length >= count) break;
    const size = describeMemory(memory, local).length;
    if (kept.length > 0 && size > room) break;
    room -= size;
    kept.push(memory);
  }
  return kept;
};

/** What woke the run, in its own words: the text related memories are found by. */
const aboutOf = (ctx: RunContext): string | undefined => {
  const text = ctx.trigger.events
    .flatMap((event) => (event.text === undefined ? [] : [event.text]))
    .join("\n")
    .slice(0, ABOUT_MAX_CHARS)
    .trim();
  return text === "" ? undefined : text;
};

const PRIVATE_BODY =
  "Your owner is writing in private mode: nothing of this conversation is kept for later. Your memories are not shown to you; you have no tools to remember, change goals, set or cancel wake-ups, or send any message besides your reply. Your summary is replaced by a fixed line, later runs never see this exchange, and it is erased from the thread once your owner writes outside private mode again. In your first reply in this private conversation, tell them once, in a few words, that you will not remember it, so later answers cannot take it into account. If they ask you to remember or schedule something, tell them to say it again outside private mode.";

const memorySections = (
  ctx: RunContext,
  config: MemoryConfig,
  local: LocalTime,
): Effect.Effect<ReadonlyArray<Section>, StoreError> =>
  Effect.gen(function* () {
    const profile = (yield* ctx.doc(PROFILE_NAMESPACE, PROFILE_KEY))?.body.trim() ?? "";
    const all = (yield* ctx.memories()).toSorted(byImportance);
    const core = fitting(
      all.filter((memory) => memory.importance >= config.coreMinImportance),
      config.coreChars,
      Number.POSITIVE_INFINITY,
      local,
    );
    const shown = new Set(core.map((memory) => memory.id));
    const about = aboutOf(ctx);
    const related =
      about === undefined
        ? []
        : fitting(
            (yield* ctx.memories({ about, limit: config.relevantCount + shown.size })).filter(
              (memory) => !shown.has(memory.id),
            ),
            config.relevantChars,
            config.relevantCount,
            local,
          );
    ctx.draft.touchMemories([...core, ...related].map((memory) => memory.id));

    const unseen = all.length - core.length - related.length;
    const parts = [
      ...(core.length === 0
        ? []
        : [["Most important:", ...core.map((memory) => describeMemory(memory, local))].join("\n")]),
      ...(related.length === 0
        ? []
        : [
            [
              "Related to what woke you:",
              ...related.map((memory) => describeMemory(memory, local)),
            ].join("\n"),
          ]),
      ...(unseen <= 0 ? [] : [`${unseen} more not shown here; ${SEARCH_MEMORIES} finds them.`]),
    ];
    return [
      ...(profile === "" ? [] : [{ title: PROFILE_SECTION_TITLE, body: profile }]),
      {
        title: MEMORY_SECTION_TITLE,
        body: parts.length === 0 ? "Nothing yet." : parts.join("\n\n"),
      },
    ];
  });

const RememberArgs = Schema.Struct({
  text: Schema.String,
  importance: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.String),
  replaces: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["owner", "you"])),
});
const ForgetArgs = Schema.Struct({ id: Schema.String });
const SearchArgs = Schema.Struct({
  query: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
});

const decodeRemember = Schema.decodeUnknownOption(RememberArgs);
const decodeForget = Schema.decodeUnknownOption(ForgetArgs);
const decodeSearch = Schema.decodeUnknownOption(SearchArgs);

const refuse = (reason: string) => new ToolError({ reason });

const parsed =
  <A>(decode: (input: unknown) => Option.Option<A>, expected: string) =>
  (input: unknown): Effect.Effect<A, ToolError> =>
    Option.match(decode(input ?? {}), {
      onNone: () => Effect.fail(refuse(`invalid arguments; expected ${expected}`)),
      onSome: Effect.succeed,
    });

const sameText = (a: string, b: string): boolean =>
  a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

const IMPORTANCE_GUIDE = `${MAX_IMPORTANCE}: a rule for every answer (the language to use, the currency they think in, a hard no such as never trading perpetuals). 4: a lasting preference, plan or view that bears on many answers (their risk tolerance, their horizon). ${DEFAULT_IMPORTANCE}: useful context (the default). 2: minor. ${MIN_IMPORTANCE}: trivial. From ${DEFAULT_CORE_MIN_IMPORTANCE} up it is in front of you on every run.`;

const REMEMBER_DESCRIPTION = `Keep a lasting fact about your owner for every later run, or correct one you keep. Memory holds who they are and how to address them, the language and currency they think in, their views on markets and assets, how they invest and what they avoid, their circumstances, and how they want you to work: what to watch, when to speak, what to do for them regularly. What they want their money to achieve, and by when, is their goals instead.
A standing request that needs you to act at a time ("a summary every Sunday") is kept here as their wish; how to do it goes in a skill (write_skill), and when in a repeating wake_me that names both ids.
Not here: small talk, what happened in this run, figures that go stale (balances, prices, P&L: your tools give fresh ones), or a secret's value (refused).
One memory holds one subject, in a sentence that stands on its own, in your owner's language, about them in the third person ("Owner never trades perpetuals."). When your owner changes their mind on a subject you keep, even in part, pass that memory's id as \`replaces\` and write their whole current view in one sentence ("Owner accepts high risk for about 20% of the portfolio and wants the rest kept low risk."): the old view is never kept beside the new. Check "${MEMORY_SECTION_TITLE}" or ${SEARCH_MEMORIES} for one to replace first. Give \`until\` for what stops being true at a known time (a trip, an event, a temporary position).
When your owner asked you to remember something, tell them in a few words what you kept.
Returns the id and the text as kept.`;

const memoryTools = (
  ctx: RunContext,
  config: MemoryConfig,
  local: LocalTime,
): ReadonlyArray<BotTool> => {
  const fromOwnerMessage = ctx.trigger.kind === MESSAGE && ctx.trigger.provenance === "owner";

  const find = (id: string) =>
    Effect.flatMap(ctx.memories(), (memories) => {
      const memory = memories.find((candidate) => candidate.id === id);
      return memory === undefined
        ? Effect.fail(
            refuse(`there is no memory with id "${id}"; ${SEARCH_MEMORIES} shows what you keep`),
          )
        : Effect.succeed(memory);
    });

  const remember = (input: unknown) =>
    Effect.gen(function* () {
      const args = yield* parsed(
        decodeRemember,
        '{ text: string, importance?: 1-5, until?: string, replaces?: string, source?: "owner" | "you" }',
      )(input);
      const text = args.text.trim();
      const textProblem = memoryTextProblem(text, config);
      if (textProblem !== undefined) return yield* refuse(textProblem);
      const replaced = args.replaces === undefined ? undefined : yield* find(args.replaces);
      const importance = args.importance ?? replaced?.importance ?? DEFAULT_IMPORTANCE;
      const rankProblem = importanceProblem(importance);
      if (rankProblem !== undefined) return yield* refuse(rankProblem);
      const until = args.until === undefined ? undefined : parseUntil(args.until, ctx.now, local);
      if (typeof until === "string") return yield* refuse(until);
      const expiresAt = until === undefined ? replaced?.expiresAt : until.expiresAt;

      const kept = yield* ctx.memories();
      if (replaced === undefined) {
        const same = kept.find((memory) => sameText(memory.text, text));
        if (same !== undefined)
          return { ...asResult(same, local), note: "you already keep exactly this" };
        if (kept.length >= config.maxMemories)
          return yield* refuse(
            `you keep ${kept.length} memories, the limit; forget or merge some first`,
          );
      }
      // Only a run answering the owner can hear them say something; anywhere else it is the bot's own finding.
      const source: MemorySource =
        args.source === undefined && replaced !== undefined
          ? replaced.source
          : args.source === "owner" && fromOwnerMessage
            ? "owner"
            : "bot";
      const memory = yield* ctx.draft.putMemory({
        id: replaced?.id,
        text,
        source,
        importance,
        expiresAt,
      });
      return {
        ...asResult(memory, local),
        ...(replaced !== undefined && { replaced: replaced.text }),
      };
    });

  return [
    {
      name: REMEMBER,
      description: REMEMBER_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: `The fact, in one sentence that makes sense on its own; at most ${config.maxChars} characters.`,
          },
          importance: {
            type: "integer",
            minimum: MIN_IMPORTANCE,
            maximum: MAX_IMPORTANCE,
            description: `${IMPORTANCE_GUIDE} When replacing, leave it out to keep the old one.`,
          },
          until: {
            type: "string",
            description: `When it stops being true: a date (YYYY-MM-DD, the end of that day in your owner's zone) or a time with a zone offset. Leave it out for something lasting. When replacing, leave it out to keep the old end, or pass "${NEVER}" to make it lasting.`,
          },
          replaces: {
            type: "string",
            description: "The id of the memory this corrects or supersedes.",
          },
          source: {
            type: "string",
            enum: ["owner", "you"],
            description:
              '"owner" when your owner said it or asked you to remember it; "you" when you concluded it yourself.',
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
      execute: remember,
    },
    {
      name: FORGET,
      description:
        'Delete one memory for good: when your owner withdraws a wish or a fact ("forget the tax thing") and nothing takes its place, or when it is wrong; any wake-up that serves it ends with it. When they state a new view on the same subject, use remember with replaces instead. Tell your owner what you forgot.',
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "The memory's id." } },
        required: ["id"],
        additionalProperties: false,
      },
      execute: (input) =>
        Effect.gen(function* () {
          const { id } = yield* parsed(decodeForget, "{ id: string }")(input);
          const memory = yield* find(id);
          ctx.draft.deleteMemory(memory.id);
          return { forgot: memory.text };
        }),
    },
    {
      name: SEARCH_MEMORIES,
      description: `Search everything you remember, beyond what "${MEMORY_SECTION_TITLE}" shows: the best matches for the words, weighed with importance and how recent they are. Leave the query out to list the most important first. Use it before answering something your owner may have told you before, and before remember, to find a memory to correct.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to look for, in any language." },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: config.searchResults,
            description: `How many to return; default ${config.searchResults}.`,
          },
        },
        additionalProperties: false,
      },
      execute: (input) =>
        Effect.gen(function* () {
          const args = yield* parsed(decodeSearch, "{ query?: string, limit?: number }")(input);
          const about = args.query?.trim() || undefined;
          const limit = Math.min(
            Math.max(1, Math.floor(args.limit ?? config.searchResults)),
            config.searchResults,
          );
          const found = yield* ctx.memories({ about, limit });
          ctx.draft.touchMemories(found.map((memory) => memory.id));
          return found.map((memory) => asResult(memory, local));
        }),
    },
  ];
};

/**
 * Long-term memory: one fact per memory, each with a source, an importance and an optional end.
 * Every run sees the most important ones and those related to what woke it; the rest are a
 * search away. A private run sees none of it and can keep nothing.
 */
export const memory = (config?: Partial<MemoryConfig>): Capability => {
  const resolved: MemoryConfig = { ...DEFAULT_MEMORY_CONFIG, ...config };
  const local = makeLocalTime(resolved.timeZone);
  return {
    name: "memory",
    recall: (ctx) =>
      ctx.trigger.private
        ? Effect.succeed([{ title: PRIVATE_SECTION_TITLE, body: PRIVATE_BODY }])
        : memorySections(ctx, resolved, local),
    tools: (tools, ctx) =>
      ctx.trigger.private ? tools : [...tools, ...memoryTools(ctx, resolved, local)],
  };
};
