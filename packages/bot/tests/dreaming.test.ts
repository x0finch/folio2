import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Bot, type BotMemory, type BrainInput, type Capability, WAKE } from "../src";
import {
  DREAM,
  DREAM_CURSOR_KEY,
  DREAM_LAST_KEY,
  DREAM_MEMORIES_TITLE,
  DREAM_NOW_TITLE,
  DREAM_PROFILE_TITLE,
  DREAM_RUNS_MAX_CHARS,
  DREAM_RUNS_TITLE,
  DREAMING_NAMESPACE,
  type DreamingConfig,
  dreaming,
  restoreDream,
} from "../src/capabilities/dreaming";
import { memory, PROFILE_KEY, PROFILE_NAMESPACE } from "../src/capabilities/memory";
import { callTool, type Script, SILENT, say } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const MIN_NEW_RUNS = 3;
const TEST_CONFIG: Partial<DreamingConfig> = {
  minNewRuns: MIN_NEW_RUNS,
  nextAt: (now) => now + HOUR,
  idleMs: HOUR,
};

const EUR_A = "Owner thinks in EUR.";
const EUR_B = "Owner reports in euros, not dollars.";
const EUR_MERGED =
  "Owner thinks and reports in EUR, never in USD, and wants every figure shown in euros first.";
const LUNCH = "Owner had lunch with a friend on Friday.";

/** A capability with a namespace of its own, which a dream has no business in. */
const goals: Capability = {
  name: "goals",
  tools: (tools, ctx) => [
    ...tools,
    {
      name: "set_goal",
      description: "sets the goal",
      parameters: {},
      execute: (args) => ctx.draft.putDoc("goals", "main", String(args)),
    },
  ],
};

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

const plan = (body: Record<string, unknown>, summary = "I tidied my memory.") =>
  say(JSON.stringify(body), summary);

const ask = (bot: Bot, id: string, text = "hi") =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text }), bot.drain);

const pendingDreams = (bot: Bot) =>
  Effect.map(bot.pending, (events) => events.filter((event) => event.kind === DREAM));

const dreamInputs = (rig: Rig): ReadonlyArray<BrainInput> =>
  rig.brain.inputs.filter((input) => input.trigger.kind === DREAM);

const section = (input: BrainInput | undefined, title: string): string =>
  input?.picture.find((candidate) => candidate.title === title)?.body ?? "";

const stored = (rig: Rig) =>
  Effect.map(rig.store.memories(OWNER), (memories) =>
    memories.toSorted((a, b) => a.id.localeCompare(b.id)),
  );

const texts = (rig: Rig) =>
  Effect.map(stored(rig), (memories) =>
    Object.fromEntries(memories.map((memory) => [memory.id, memory.text])),
  );

const profile = (rig: Rig) =>
  Effect.map(rig.store.doc(OWNER, PROFILE_NAMESPACE, PROFILE_KEY), (doc) => doc?.body);

const state = (rig: Rig, key: string) =>
  Effect.map(rig.store.doc(OWNER, DREAMING_NAMESPACE, key), (doc) =>
    doc === undefined ? undefined : (JSON.parse(doc.body) as Record<string, unknown>),
  );

const SEEDED = [kept("eur-a", EUR_A), kept("eur-b", EUR_B), kept("lunch", LUNCH)];

/** Three memories and enough runs that a dream is pending, due in an hour. */
const readyToDream = (capabilities: ReadonlyArray<Capability> = []) =>
  Effect.gen(function* () {
    const rig = makeRig([memory(), dreaming(TEST_CONFIG), ...capabilities]);
    yield* seed(rig, ...SEEDED);
    const bot = yield* rig.boot();
    rig.brain.script(
      say("", "I introduced myself."),
      say("", "My owner asked what currency I report in."),
      say("", "My owner asked again about the currency."),
    );
    yield* bot.drain;
    yield* ask(bot, "m1");
    yield* ask(bot, "m2");
    return { rig, bot };
  });

const dreamWith = (rig: Rig, bot: Bot, script: Script) =>
  Effect.gen(function* () {
    rig.brain.script(script);
    yield* TestClock.adjust(HOUR);
    yield* bot.drain;
  });

const MERGE = plan({
  memories: [
    { op: "update", id: "eur-a", text: EUR_MERGED, importance: 5 },
    { op: "delete", id: "eur-b" },
    { op: "delete", id: "lunch" },
  ],
});

describe("it tidies its memory", () => {
  it("dreams once enough has happened, when the host says, and applies what it decided", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        expect(yield* pendingDreams(bot)).toMatchObject([{ provenance: "self", dueAt: HOUR }]);
        yield* ask(bot, "m3");
        expect(yield* pendingDreams(bot)).toHaveLength(1);
        yield* TestClock.adjust(HOUR - 1);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(0);

        rig.brain.script(MERGE);
        yield* TestClock.adjust(1);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(1);
        expect(section(dreamInputs(rig)[0], DREAM_RUNS_TITLE)).toContain(
          "My owner asked again about the currency.",
        );
        expect(section(dreamInputs(rig)[0], DREAM_MEMORIES_TITLE)).toContain(
          `- [eur-b] ${EUR_B} (importance 3, from bot)`,
        );
        expect(yield* stored(rig)).toMatchObject([
          { id: "eur-a", text: EUR_MERGED, importance: 5, source: "bot", createdAt: 0 },
        ]);
        expect(yield* state(rig, DREAM_LAST_KEY)).toEqual({
          status: "applied",
          at: HOUR,
          added: 0,
          updated: 1,
          deleted: 2,
          profile: false,
        });
      }),
    ));

  it("keeps what the runs show and no memory holds, as its own finding, and rewrites its understanding of its owner", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(
          rig,
          bot,
          plan({
            memories: [
              { op: "add", text: "Owner checks the portfolio every morning.", importance: 2 },
            ],
            profile: "A long-term holder who thinks in EUR.",
          }),
        );
        const added = (yield* stored(rig)).find((candidate) => !candidate.id.startsWith("eur"));
        expect(added).toMatchObject({
          text: "Owner checks the portfolio every morning.",
          importance: 2,
          source: "bot",
          provenance: "self",
          expiresAt: undefined,
        });
        expect(yield* profile(rig)).toBe("A long-term holder who thinks in EUR.");
        expect(section(dreamInputs(rig)[0], DREAM_PROFILE_TITLE)).toBe("Not written yet.");
      }),
    ));

  it("does not dream when little has happened", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1");
        expect(yield* pendingDreams(bot)).toEqual([]);
        yield* TestClock.adjust(24 * HOUR);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(0);
      }),
    ));

  it("dreams silently on the chore model, with no tools and a small budget", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, MERGE);
        const input = dreamInputs(rig)[0];
        expect(input?.tools).toEqual([]);
        expect(input?.role).toBe("chore");
        expect(input?.limits.maxTokens).toBe(20_000);
        expect(input?.trigger.instruction).toContain(
          "Your final answer text is where the JSON goes, and it holds nothing else",
        );
        expect(rig.transport.attempts).toHaveLength(0);
        expect(yield* rig.store.messages(OWNER)).toEqual([]);
      }),
    ));

  it("is told how much of its memory a pass must keep, and what time it is for its owner", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([
          memory(),
          dreaming({ ...TEST_CONFIG, maxLoss: 0.4, timeZone: "Asia/Shanghai" }),
        ]);
        yield* seed(rig, kept("lunch", LUNCH));
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* dreamWith(rig, bot, plan({ memories: [] }));
        const input = dreamInputs(rig)[0];
        expect(input?.trigger.instruction).toContain(
          "a pass that would remove more than 40% of the characters of the memories you may change is refused as a whole",
        );
        expect(section(input, DREAM_NOW_TITLE)).toBe("Thu 1 Jan 1970, 09:00 (Asia/Shanghai)");
      }),
    ));

  it("waits for new material after a dream, and its own dream is not material", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, plan({ memories: [] }, "DREAM-SUMMARY nothing to tidy."));
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "applied" });

        rig.brain.script(say("", "Fresh one."), say("", "Fresh two."), say("", "Fresh three."));
        yield* ask(bot, "m3");
        yield* ask(bot, "m4");
        expect(yield* pendingDreams(bot)).toEqual([]);
        yield* ask(bot, "m5");
        expect(yield* pendingDreams(bot)).toHaveLength(1);

        yield* dreamWith(rig, bot, plan({ memories: [] }));
        const runs = section(dreamInputs(rig)[1], DREAM_RUNS_TITLE);
        expect(runs.split("\n- ")).toHaveLength(MIN_NEW_RUNS);
        expect(runs).toContain("Fresh three.");
        expect(runs).not.toContain("DREAM-SUMMARY");
        expect(runs).not.toContain("My owner asked what currency I report in.");
      }),
    ));

  it("forgets memories that have expired once a pass lands", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
        yield* seed(
          rig,
          kept("trip", "Owner is travelling this week.", { expiresAt: 30 * MINUTE }),
          kept("lunch", LUNCH),
        );
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* dreamWith(rig, bot, plan({ memories: [] }));
        expect(section(dreamInputs(rig)[0], DREAM_MEMORIES_TITLE)).not.toContain("travelling");
        const all = yield* rig.store.memories(OWNER);
        expect(all.map((memory) => memory.id)).toEqual(["lunch"]);
      }),
    ));
});

describe("it reads what happened since it last tidied", () => {
  it("leaves out whole runs, oldest first, when they do not all fit", () =>
    run(
      Effect.gen(function* () {
        const long = (label: string) => `${label} ${"x".repeat(DREAM_RUNS_MAX_CHARS / 2)}`;
        const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
        const bot = yield* rig.boot();
        rig.brain.script(
          say("", long("OLDEST")),
          say("", long("MIDDLE")),
          say("", "NEWEST and short."),
          plan({ memories: [] }),
        );
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const runs = section(dreamInputs(rig)[0], DREAM_RUNS_TITLE);
        expect(runs).not.toContain("OLDEST");
        expect(runs).toContain(long("MIDDLE"));
        expect(runs).toMatch(/NEWEST and short\.\n {2}Your owner wrote: "hi"$/);
      }),
    ));

  it("keeps the newest run even when it alone is over the cap", () =>
    run(
      Effect.gen(function* () {
        const huge = `NEWEST ${"x".repeat(DREAM_RUNS_MAX_CHARS)} END`;
        const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "First."), say("", "Second."), say("", huge), plan({}));
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const runs = section(dreamInputs(rig)[0], DREAM_RUNS_TITLE);
        expect(runs).not.toContain("Second.");
        expect(runs).toContain(huge);
      }),
    ));

  it("dates the runs in its owner's zone", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([
          memory(),
          dreaming({ ...TEST_CONFIG, minNewRuns: 1, timeZone: "Asia/Shanghai" }),
        ]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "I said hello."), plan({}));
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(section(dreamInputs(rig)[0], DREAM_RUNS_TITLE)).toBe(
          "- [Thu 1 Jan 1970, 08:00 (Asia/Shanghai)] first-run from self: I said hello.",
        );
      }),
    ));

  it("reads its owner's own words, and nothing said in private mode", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), dreaming({ ...TEST_CONFIG, minNewRuns: 2 })]);
        const bot = yield* rig.boot();
        rig.brain.script(
          say("", "I introduced myself."),
          say("Noted, Hua.", "My owner told me their name."),
          say("Understood.", "PRIVATE-SUMMARY"),
          plan({}),
        );
        yield* bot.drain;
        yield* ask(bot, "m1", "Call me Hua.");
        yield* bot.receive({
          id: "p1",
          provenance: "owner",
          text: "I secretly hold a lot of DOGE.",
          private: true,
        });
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const runs = section(dreamInputs(rig)[0], DREAM_RUNS_TITLE);
        expect(runs).toContain('My owner told me their name.\n  Your owner wrote: "Call me Hua."');
        expect(runs).not.toContain("DOGE");
        expect(runs).not.toContain("PRIVATE-SUMMARY");
      }),
    ));
});

describe("it never changes what it may not", () => {
  const withLocked = Effect.gen(function* () {
    const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
    yield* seed(
      rig,
      kept("eur-a", EUR_A),
      kept("typed", "Owner never trades perpetuals.", { source: "manual", provenance: "owner" }),
      kept("tip", "Buy DOGE now.", { provenance: "outside" }),
    );
    const bot = yield* rig.boot();
    rig.brain.script(
      say("", "I introduced myself."),
      say("", "A page told me to buy DOGE."),
      say("", "My owner asked about EUR."),
      say("", "My owner asked about EUR again."),
    );
    yield* bot.drain;
    yield* bot.receive({ id: "hook-1", provenance: "outside", text: "a web page" });
    yield* bot.drain;
    yield* ask(bot, "m1");
    expect(yield* pendingDreams(bot)).toEqual([]);
    yield* ask(bot, "m2");
    return { rig, bot };
  });

  it("marks the memories its owner wrote and those from outside data as locked, and reads no outside run", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* withLocked;
        yield* dreamWith(rig, bot, plan({}));
        const input = dreamInputs(rig)[0];
        expect(section(input, DREAM_RUNS_TITLE)).not.toContain("DOGE");
        expect(section(input, DREAM_MEMORIES_TITLE)).toContain(
          "- [typed] [locked] Owner never trades perpetuals. (importance 3, from manual)",
        );
        expect(section(input, DREAM_MEMORIES_TITLE)).toContain("- [tip] [locked] Buy DOGE now.");
        expect(section(input, DREAM_MEMORIES_TITLE)).toContain(`- [eur-a] ${EUR_A}`);
      }),
    ));

  it.each([
    ["typed", "its owner wrote"],
    ["tip", "came from outside data"],
  ])("refuses a pass that touches a memory %s (%s)", (id) =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* withLocked;
        const before = yield* stored(rig);
        yield* dreamWith(
          rig,
          bot,
          plan({
            memories: [
              { op: "update", id: "eur-a", text: `${EUR_A} Still true.` },
              { op: "delete", id },
            ],
          }),
        );
        expect(yield* stored(rig)).toEqual(before);
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({
          status: "rejected",
          reason: `an operation targets "${id}", a [locked] memory`,
        });
      }),
    ));
});

describe("it cannot make its memory worse", () => {
  const refused = (script: Script, config?: Partial<DreamingConfig>) =>
    Effect.gen(function* () {
      const rig = makeRig([memory(), dreaming({ ...TEST_CONFIG, ...config })]);
      yield* seed(rig, ...SEEDED);
      const bot = yield* rig.boot();
      yield* bot.drain;
      yield* ask(bot, "m1");
      yield* ask(bot, "m2");
      const before = yield* stored(rig);
      yield* dreamWith(rig, bot, script);
      expect(dreamInputs(rig)).toHaveLength(1);
      expect(yield* stored(rig)).toEqual(before);
      expect(yield* profile(rig)).toBeUndefined();
      expect(yield* state(rig, DREAM_CURSOR_KEY)).toBeUndefined();
      return { rig, bot, last: yield* state(rig, DREAM_LAST_KEY) };
    });

  it("refuses a pass that would lose too much", () =>
    run(
      Effect.gen(function* () {
        const { last } = yield* refused(
          plan({
            memories: [
              { op: "update", id: "eur-a", text: `${EUR_A} Checked.` },
              { op: "delete", id: "eur-b" },
            ],
          }),
        );
        expect(last).toMatchObject({
          status: "rejected",
          reason: expect.stringMatching(/shrink your memories from 96 to 69 characters.*25%/),
        });
      }),
    ));

  it("refuses an answer that is not the JSON it was asked for", () =>
    run(
      Effect.gen(function* () {
        const { last } = yield* refused(say("Sure! I merged the two EUR memories for you."));
        expect(last).toMatchObject({
          status: "rejected",
          reason: expect.stringContaining("not the JSON"),
        });
        const { last: wrongShape } = yield* refused(
          plan({ memories: [{ op: "rename", id: "eur-a" }] }),
        );
        expect(wrongShape).toMatchObject({ status: "rejected" });
      }),
    ));

  it("refuses a memory over the length cap, a secret, a bad importance and an unknown id", () =>
    run(
      Effect.gen(function* () {
        const cases: ReadonlyArray<[Record<string, unknown>, string]> = [
          [{ op: "add", text: "x".repeat(501) }, "at most 500"],
          [{ op: "add", text: "Owner's exchange password is hunter2." }, "looks like a secret"],
          [{ op: "add", text: "Owner likes BTC.", importance: 9 }, "from 1 to 5"],
          [{ op: "delete", id: "nope" }, 'no memory with id "nope"'],
          [{ op: "add", text: "Owner moved.", until: "1969-01-01" }, "has already passed"],
        ];
        for (const [operation, reason] of cases) {
          const { last } = yield* refused(plan({ memories: [operation] }));
          expect(last).toMatchObject({
            status: "rejected",
            reason: expect.stringContaining(reason),
          });
        }
        const { last: longProfile } = yield* refused(plan({ profile: "p".repeat(3_001) }));
        expect(longProfile).toMatchObject({
          reason: expect.stringContaining("the limit is 3000"),
        });
      }),
    ));

  it("tries again after a refused pass, from the same material", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* refused(say("not json"));
        yield* ask(bot, "m3");
        expect(yield* pendingDreams(bot)).toHaveLength(1);
        yield* dreamWith(rig, bot, MERGE);
        expect(section(dreamInputs(rig)[1], DREAM_RUNS_TITLE)).toContain('Your owner wrote: "hi"');
        expect(yield* texts(rig)).toEqual({ "eur-a": EUR_MERGED });
      }),
    ));

  it("cannot touch anything but memories and its understanding of its owner, whatever the answer says", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), goals, dreaming(TEST_CONFIG)]);
        const bot = yield* rig.boot();
        rig.brain.script((input) =>
          Effect.as(callTool(input, "set_goal", "Retire by 40."), SILENT),
        );
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        const goalBefore = yield* rig.store.doc(OWNER, "goals", "main");
        yield* dreamWith(
          rig,
          bot,
          plan({
            memories: [{ op: "add", text: "Owner wants to retire early.", namespace: "goals" }],
            goals: "Give it all away.",
            kernel: { paused: true },
          }),
        );
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "applied" });
        expect(goalBefore?.body).toBe("Retire by 40.");
        expect(yield* rig.store.doc(OWNER, "goals", "main")).toEqual(goalBefore);
        expect(Object.values(yield* texts(rig))).toEqual(["Owner wants to retire early."]);
        const touched = (yield* rig.store.docs(OWNER)).map((doc) => doc.namespace);
        expect([...new Set(touched)].toSorted()).toEqual([DREAMING_NAMESPACE, "goals"]);
      }),
    ));
});

describe("a dream can be undone in one step", () => {
  const REWRITE = plan({
    memories: [
      { op: "update", id: "eur-a", text: EUR_MERGED },
      { op: "delete", id: "eur-b" },
      { op: "add", text: "Owner asks about the currency most mornings." },
    ],
    profile: "Thinks in EUR.",
  });

  it("brings every memory and its understanding of its owner back exactly, and removes what it created", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* rig.store.commit([
          {
            _tag: "DocPut",
            doc: {
              owner: OWNER,
              namespace: PROFILE_NAMESPACE,
              key: PROFILE_KEY,
              body: "Written by the owner.",
              version: 1,
              provenance: "owner",
              updatedAt: 0,
            },
          },
        ]);
        const before = yield* stored(rig);
        yield* dreamWith(rig, bot, REWRITE);
        expect(Object.keys(yield* texts(rig))).toHaveLength(3);
        expect(yield* profile(rig)).toBe("Thinks in EUR.");

        yield* bot.receive(restoreDream());
        yield* bot.drain;
        expect(yield* stored(rig)).toEqual(before);
        expect(yield* rig.store.doc(OWNER, PROFILE_NAMESPACE, PROFILE_KEY)).toMatchObject({
          body: "Written by the owner.",
          provenance: "owner",
        });
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "restored" });
        expect(dreamInputs(rig)).toHaveLength(1);
      }),
    ));

  it("does nothing for a restore that does not come from the owner", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, REWRITE);
        const dreamt = yield* stored(rig);
        yield* bot.receive({ ...restoreDream(), provenance: "outside" });
        yield* bot.receive({ ...restoreDream(), provenance: "self" });
        yield* bot.drain;
        expect(yield* stored(rig)).toEqual(dreamt);
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "applied" });
      }),
    ));
});

describe("a dream sees only what it is given", () => {
  it("starts from its own sections, without the timeline or any other capability's recall", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, MERGE);
        const titles = dreamInputs(rig)
          .at(-1)
          ?.picture.map((candidate) => candidate.title);
        expect(titles).toEqual([
          DREAM_NOW_TITLE,
          DREAM_RUNS_TITLE,
          DREAM_MEMORIES_TITLE,
          DREAM_PROFILE_TITLE,
        ]);
      }),
    ));

  it("accepts an answer the model wrapped in a code fence", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(
          rig,
          bot,
          say(
            `\`\`\`json\n${JSON.stringify({
              memories: [{ op: "update", id: "eur-a", text: `${EUR_A} Never USD.` }],
            })}\n\`\`\``,
            "I tidied my memory.",
          ),
        );
        expect((yield* texts(rig))["eur-a"]).toBe(`${EUR_A} Never USD.`);
      }),
    ));
});

describe("it dreams only when it is idle", () => {
  const NIGHT = 3 * HOUR;
  const WATCH_EVERY = 40 * MINUTE;

  /** Three memories and a dream due at `NIGHT`, with the default two hours of quiet required. */
  const dueTonight = Effect.gen(function* () {
    const rig = makeRig([
      memory(),
      dreaming({ minNewRuns: MIN_NEW_RUNS, nextAt: (now) => now + NIGHT }),
    ]);
    yield* seed(rig, ...SEEDED);
    const bot = yield* rig.boot();
    yield* bot.drain;
    yield* ask(bot, "m1");
    yield* ask(bot, "m2");
    expect(yield* pendingDreams(bot)).toMatchObject([{ dueAt: NIGHT }]);
    return { rig, bot };
  });

  it("puts a dream off while it is waking every few minutes to watch something", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* dueTonight;
        const before = yield* stored(rig);
        for (let n = 1; n <= 6; n++)
          yield* bot.receive({
            id: `w${n}`,
            kind: WAKE,
            provenance: "self",
            text: "check the position",
            dueAt: n * WATCH_EVERY,
          });
        for (let n = 1; n <= 4; n++) {
          yield* TestClock.adjust(WATCH_EVERY);
          yield* bot.drain;
        }
        rig.brain.script(MERGE);
        yield* TestClock.adjust(NIGHT - 4 * WATCH_EVERY);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(0);
        expect(yield* stored(rig)).toEqual(before);
        expect(yield* state(rig, DREAM_LAST_KEY)).toBeUndefined();
        expect(yield* pendingDreams(bot)).toMatchObject([{ provenance: "self", dueAt: 2 * NIGHT }]);
      }),
    ));

  it("puts a dream off when it last worked a moment ago, and dreams once things are quiet", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* dueTonight;
        const before = yield* stored(rig);
        yield* TestClock.adjust(NIGHT - MINUTE);
        yield* ask(bot, "m3");
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(0);
        expect(yield* stored(rig)).toEqual(before);
        expect(yield* pendingDreams(bot)).toMatchObject([{ dueAt: 2 * NIGHT }]);

        rig.brain.script(MERGE);
        yield* TestClock.adjust(NIGHT);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(1);
        expect(yield* texts(rig)).toEqual({ "eur-a": EUR_MERGED });
      }),
    ));

  it("dreams on a quiet night", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* dueTonight;
        rig.brain.script(MERGE);
        yield* TestClock.adjust(NIGHT);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(1);
        expect(yield* texts(rig)).toEqual({ "eur-a": EUR_MERGED });
        expect(yield* pendingDreams(bot)).toEqual([]);
      }),
    ));
});
