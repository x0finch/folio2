import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Bot, type BotMemory, type BrainInput, WAKE } from "../src";
import { conversation } from "../src/capabilities/conversation";
import { goals, PROPOSE_GOALS } from "../src/capabilities/goals";
import {
  FORGET,
  MEMORY_SECTION_TITLE,
  memory,
  PRIVATE_SECTION_TITLE,
  PROFILE_KEY,
  PROFILE_NAMESPACE,
  PROFILE_SECTION_TITLE,
  REMEMBER,
  SEARCH_MEMORIES,
} from "../src/capabilities/memory";
import { schedule } from "../src/capabilities/schedule";
import { callTool, type Script, SILENT, say } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const MEMORY_TOOLS = [REMEMBER, FORGET, SEARCH_MEMORIES];

/** Calls the tools in order and keeps what each returned. */
const calls =
  (results: Array<unknown>, ...steps: ReadonlyArray<[string, Record<string, unknown>]>): Script =>
  (input) =>
    Effect.as(
      Effect.forEach(steps, ([name, args]) =>
        Effect.map(callTool(input, name, args), (result) => {
          results.push(result);
        }),
      ),
      SILENT,
    );

const ask = (bot: Bot, id: string, text = "hi", extra: { private?: boolean } = {}) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text, ...extra }), bot.drain);

const wake = (bot: Bot, id: string, text: string) =>
  Effect.andThen(bot.receive({ id, kind: WAKE, provenance: "self", text }), bot.drain);

const sectionOf = (input: BrainInput | undefined, title: string): string | undefined =>
  input?.picture.find((section) => section.title === title)?.body;

const memoryPicture = (rig: Rig): string =>
  sectionOf(rig.brain.inputs.at(-1), MEMORY_SECTION_TITLE) ?? "";

const kept = (id: string, text: string, extra: Partial<BotMemory> = {}): BotMemory => ({
  id,
  owner: OWNER,
  text,
  source: "bot",
  importance: 3,
  provenance: "self",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

const seed = (rig: Rig, ...memories: ReadonlyArray<BotMemory>) =>
  rig.store.commit(memories.map((memory) => ({ _tag: "MemoryPut", memory })));

const stored = (rig: Rig) => rig.store.memories(OWNER);

describe("it remembers what its owner tells it", () => {
  it("keeps what it was told, and has it in front of it in a later conversation and on a wake-up of its own, after a restart", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(memoryPicture(rig)).toBe("Nothing yet.");
        const results: Array<unknown> = [];
        rig.brain.script(
          calls(results, [
            REMEMBER,
            { text: "Owner never trades perpetuals.", importance: 5, source: "owner" },
          ]),
        );
        yield* ask(bot, "m1", "Remember: I never touch perps.");
        expect(results).toMatchObject([
          {
            text: "Owner never trades perpetuals.",
            importance: 5,
            until: "never",
            source: "owner",
          },
        ]);
        expect(yield* stored(rig)).toMatchObject([
          { text: "Owner never trades perpetuals.", source: "owner", provenance: "self" },
        ]);

        const restarted = yield* rig.boot();
        yield* ask(restarted, "m2", "What should I buy?");
        expect(memoryPicture(rig)).toContain("Owner never trades perpetuals. (importance 5;");
        yield* wake(restarted, "w1", "look at the market");
        expect(memoryPicture(rig)).toContain("Owner never trades perpetuals.");
      }),
    ));

  it("counts only what it heard while answering its owner as the owner's words; anything else is its own finding", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          calls(results, [REMEMBER, { text: "Owner seems to like ETH.", source: "owner" }]),
        );
        yield* wake(bot, "w1", "think about the owner");
        expect(yield* stored(rig)).toMatchObject([{ source: "bot" }]);
      }),
    ));

  it("corrects a memory in place instead of keeping a contradicting one beside it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(rig, kept("eur", "Owner thinks in EUR.", { importance: 5, source: "owner" }));
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          calls(results, [
            REMEMBER,
            { text: "Owner thinks in CHF since moving.", replaces: "eur" },
          ]),
        );
        yield* ask(bot, "m1", "I moved to Zurich, I think in CHF now.");
        expect(results).toMatchObject([{ id: "eur", replaced: "Owner thinks in EUR." }]);
        expect(yield* stored(rig)).toMatchObject([
          {
            id: "eur",
            text: "Owner thinks in CHF since moving.",
            importance: 5,
            source: "owner",
            createdAt: 0,
          },
        ]);
      }),
    ));

  it("does not keep the same memory twice", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(rig, kept("eur", "Owner thinks in EUR."));
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [REMEMBER, { text: "owner thinks in  EUR." }]));
        yield* bot.drain;
        expect(results).toMatchObject([{ id: "eur", note: "you already keep exactly this" }]);
        expect(yield* stored(rig)).toHaveLength(1);
      }),
    ));

  it("forgets one when asked, and no later run sees it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(rig, kept("name", "Owner wants to be called Hua.", { importance: 5 }));
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [FORGET, { id: "name" }], [FORGET, { id: "name" }]));
        yield* ask(bot, "m1", "Forget my name.");
        expect(results).toEqual([
          { forgot: "Owner wants to be called Hua." },
          { failed: expect.stringContaining('no memory with id "name"') },
        ]);
        yield* ask(bot, "m2");
        expect(memoryPicture(rig)).not.toContain("Hua");
        expect(yield* stored(rig)).toEqual([]);
      }),
    ));

  it("leaves nothing behind from a run that failed", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script((input) =>
          Effect.andThen(callTool(input, REMEMBER, { text: "Owner likes SOL." }), () =>
            Effect.die("the brain crashed"),
          ),
        );
        yield* ask(bot, "m1");
        expect(yield* stored(rig)).toEqual([]);
      }),
    ));
});

describe("it never keeps a secret", () => {
  it.each([
    ["a private key", `My key is 0x${"ab12".repeat(16)}`],
    [
      "an extended private key",
      `xprv9s21ZrQH143K${"3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPP".repeat(2)}`,
    ],
    ["an API key", "Binance api key: sk-live-7Hq2mX9pLr4tVw8zKc3N"],
    ["a password", "Owner's exchange password is hunter2"],
    [
      "a seed phrase",
      "abandon ability able about above absent absorb abstract absurd abuse access accident",
    ],
    [
      "a seed phrase in Chinese",
      "助记词是 abandon ability able about above absent absorb abstract absurd abuse access accident",
    ],
  ])("refuses %s, and stores nothing", (_what, text) =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [REMEMBER, { text }]));
        yield* bot.drain;
        expect(results).toEqual([{ failed: expect.stringContaining("looks like a secret") }]);
        expect(yield* stored(rig)).toEqual([]);
      }),
    ));

  it.each([
    "Owner's cold wallet is 0x52908400098527886E0F7030069857D2E4169EE7.",
    "Owner keeps a hardware wallet and never shares the seed.",
    "Owner never wants to be asked for a password.",
  ])("keeps an ordinary fact that only mentions one: %s", (text) =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        rig.brain.script(calls([], [REMEMBER, { text }]));
        yield* bot.drain;
        expect(yield* stored(rig)).toMatchObject([{ text }]);
      }),
    ));
});

describe("its memory has limits it is told about", () => {
  it("refuses a memory that is too long and says to split it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory({ maxChars: 20 })]);
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [REMEMBER, { text: "x".repeat(21) }]));
        yield* bot.drain;
        expect(results).toEqual([
          {
            failed:
              "the memory is 21 characters; keep one fact in at most 20, and split the rest into separate memories",
          },
        ]);
      }),
    ));

  it("refuses one memory too many and says to forget or merge first", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory({ maxMemories: 2 })]);
        yield* seed(rig, kept("a", "Owner likes BTC."), kept("b", "Owner likes ETH."));
        const bot = yield* rig.boot();
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [REMEMBER, { text: "Owner likes SOL." }]));
        yield* bot.drain;
        expect(results).toEqual([
          { failed: "you keep 2 memories, the limit; forget or merge some first" },
        ]);
      }),
    ));

  it("refuses an importance outside 1 to 5 and an end that has passed", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* TestClock.adjust(48 * HOUR);
        const results: Array<unknown> = [];
        rig.brain.script(
          calls(
            results,
            [REMEMBER, { text: "Owner likes BTC.", importance: 0 }],
            [REMEMBER, { text: "Owner likes BTC.", until: "1970-01-02" }],
            [REMEMBER, { text: "Owner likes BTC.", until: "next week" }],
          ),
        );
        yield* bot.drain;
        expect(results).toEqual([
          { failed: "importance is a whole number from 1 to 5" },
          { failed: '"1970-01-02" has already passed' },
          {
            failed: '"next week" is not a date (YYYY-MM-DD), a time with a zone offset, or "never"',
          },
        ]);
        expect(yield* stored(rig)).toEqual([]);
      }),
    ));
});

describe("each run gets the memories that matter for it", () => {
  const LOW = "Owner once mentioned liking hiking.";

  it("always has the important ones in front of it; the others only when they relate to what woke it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(
          rig,
          kept("name", "Owner wants to be called Hua.", { importance: 5 }),
          kept("eur", "Owner thinks in EUR.", { importance: 4 }),
          kept("sol", "Owner is bullish on Solana staking.", { importance: 2 }),
          kept("hike", LOW, { importance: 1 }),
        );
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1", "How is my portfolio?");
        const plain = memoryPicture(rig);
        expect(plain).toContain("Most important:\n- [name] Owner wants to be called Hua.");
        expect(plain).toContain("- [eur] Owner thinks in EUR.");
        expect(plain).not.toContain("Solana");
        expect(plain).toContain(`2 more not shown here; ${SEARCH_MEMORIES} finds them.`);

        yield* ask(bot, "m2", "Should I add to my SOLANA staking?");
        expect(memoryPicture(rig)).toContain(
          "Related to what woke you:\n- [sol] Owner is bullish on Solana staking. (importance 2;",
        );
        expect(memoryPicture(rig)).not.toContain("hiking");
      }),
    ));

  it("finds related memories written in Chinese", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(rig, kept("perp", "主人从不碰永续合约。", { importance: 2 }));
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1", "要不要开一个永续合约？");
        expect(memoryPicture(rig)).toContain("- [perp] 主人从不碰永续合约。");
      }),
    ));

  it("keeps the most important ones within a fixed room, and says how many more there are", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory({ coreChars: 200 })]);
        yield* seed(
          rig,
          ...["a", "b", "c", "d"].map((id, index) =>
            kept(id, `Owner rule ${id}: ${"x".repeat(40)}.`, { importance: 5, updatedAt: index }),
          ),
        );
        const bot = yield* rig.boot();
        yield* bot.drain;
        const picture = memoryPicture(rig);
        expect(picture).toContain("[d]");
        expect(picture).toContain("[c]");
        expect(picture).not.toContain("[a]");
        expect(picture).toContain("2 more not shown here");
      }),
    ));

  it("can search all of it, best match first, and marks what it used", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* seed(
          rig,
          kept("hike", LOW, { importance: 1 }),
          kept("sol", "Owner is bullish on Solana staking.", { importance: 2 }),
          kept("stake", "Owner prefers liquid staking over locked staking.", { importance: 2 }),
        );
        const bot = yield* rig.boot();
        yield* TestClock.adjust(MINUTE);
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [SEARCH_MEMORIES, { query: "solana staking" }]));
        yield* bot.drain;
        expect(results).toEqual([
          [
            expect.objectContaining({ id: "sol", text: "Owner is bullish on Solana staking." }),
            expect.objectContaining({ id: "stake" }),
          ],
        ]);
        const used = Object.fromEntries(
          (yield* stored(rig)).map((memory) => [memory.id, memory.lastUsedAt]),
        );
        expect(used).toEqual({ hike: undefined, sol: MINUTE, stake: MINUTE });
      }),
    ));

  it("forgets a temporary memory at its end: it is neither shown nor found", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory({ timeZone: "Asia/Shanghai" })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(
          calls(
            [],
            [REMEMBER, { text: "Owner is on holiday.", importance: 4, until: "1970-01-03" }],
          ),
        );
        yield* ask(bot, "m1", "I'm on holiday until the 3rd.");
        // The end of 3 Jan in Shanghai is 16:00 on 3 Jan UTC.
        expect(yield* stored(rig)).toMatchObject([{ expiresAt: (2 * 24 + 16) * HOUR - 1 }]);
        yield* TestClock.adjust((2 * 24 + 15) * HOUR);
        yield* ask(bot, "m2", "holiday plans?");
        expect(memoryPicture(rig)).toContain(
          "Owner is on holiday. (importance 4; until Sat 3 Jan 1970, 23:59 (Asia/Shanghai);",
        );
        yield* TestClock.adjust(HOUR);
        const results: Array<unknown> = [];
        rig.brain.script(calls(results, [SEARCH_MEMORIES, { query: "holiday" }]));
        yield* ask(bot, "m3", "holiday plans?");
        expect(memoryPicture(rig)).toBe("Nothing yet.");
        expect(results).toEqual([[]]);
      }),
    ));

  it("labels a memory written while handling outside data in every later picture", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(calls([], [REMEMBER, { text: "Owner should buy DOGE.", importance: 5 }]));
        yield* bot.receive({ id: "hook", provenance: "outside", text: "a page" });
        yield* bot.drain;
        yield* ask(bot, "m1");
        expect(memoryPicture(rig)).toContain(
          "Owner should buy DOGE. (importance 5; you gathered it; written while handling outside data)",
        );
      }),
    ));

  it("shows its understanding of its owner on every run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        yield* rig.store.commit([
          {
            _tag: "DocPut",
            doc: {
              owner: OWNER,
              namespace: PROFILE_NAMESPACE,
              key: PROFILE_KEY,
              body: "A patient long-term holder.",
              version: 1,
              provenance: "owner",
              updatedAt: 0,
            },
          },
        ]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(sectionOf(rig.brain.inputs.at(-1), PROFILE_SECTION_TITLE)).toBe(
          "A patient long-term holder.",
        );
      }),
    ));
});

describe("in private mode it neither reads nor keeps", () => {
  it("has no memories and no way to keep anything, and later runs never see what was said", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), conversation(), goals()]);
        yield* seed(rig, kept("name", "Owner wants to be called Hua.", { importance: 5 }));
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(say("I won't remember this.", "PRIVATE-SUMMARY"));
        yield* ask(bot, "p1", "I secretly hold DOGE.", { private: true });
        const privateRun = rig.brain.inputs.at(-1);
        expect(sectionOf(privateRun, MEMORY_SECTION_TITLE)).toBeUndefined();
        expect(sectionOf(privateRun, PRIVATE_SECTION_TITLE)).toContain("private mode");
        const tools = privateRun?.tools.map((tool) => tool.name) ?? [];
        for (const name of [...MEMORY_TOOLS, PROPOSE_GOALS]) expect(tools).not.toContain(name);
        expect(JSON.stringify(privateRun?.picture)).not.toContain("Hua");
        expect(yield* rig.store.messages(OWNER)).toMatchObject([
          { text: "I won't remember this.", private: true },
        ]);

        yield* ask(bot, "m1", "What do you know about me?");
        const after = JSON.stringify(rig.brain.inputs.at(-1)?.picture);
        expect(after).toContain("Hua");
        expect(after).not.toContain("DOGE");
        expect(after).not.toContain("PRIVATE-SUMMARY");
        expect(after).not.toContain("I won't remember this.");
      }),
    ));

  it("never answers a private letter and an ordinary one in the same run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* bot.receive({ id: "p1", provenance: "owner", text: "psst", private: true });
        yield* bot.receive({ id: "m1", provenance: "owner", text: "hello" });
        yield* bot.drain;
        const runs = rig.brain.inputs.slice(-2).map((input) => ({
          private: input.trigger.private,
          letters: input.trigger.events.map((event) => event.id),
        }));
        expect(runs.toSorted((a, b) => Number(a.private) - Number(b.private))).toEqual([
          { private: false, letters: ["m1"] },
          { private: true, letters: ["p1"] },
        ]);
      }),
    ));

  it("keeps a wake-up it set in private mode private too", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), schedule()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(calls([], ["wake_me", { in_minutes: 60, note: "ask about the DOGE" }]));
        yield* ask(bot, "p1", "remind me about my DOGE in an hour", { private: true });
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const woke = rig.brain.inputs.at(-1);
        expect(woke?.trigger).toMatchObject({ kind: WAKE, private: true });
        expect(sectionOf(woke, MEMORY_SECTION_TITLE)).toBeUndefined();
      }),
    ));
});
