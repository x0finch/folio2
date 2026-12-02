import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Bot, type BrainInput, type Capability, WAKE } from "../src";
import {
  DREAM,
  DREAM_CURSOR_KEY,
  DREAM_LAST_KEY,
  DREAM_NOTES_TITLE,
  DREAM_NOW_TITLE,
  DREAM_RUNS_MAX_CHARS,
  DREAM_RUNS_TITLE,
  DREAMING_NAMESPACE,
  type DreamingConfig,
  dreaming,
  restoreDream,
} from "../src/capabilities/dreaming";
import { memory, NOTES_NAMESPACE, OUTSIDE_NOTE_LABEL } from "../src/capabilities/memory";
import { callTool, type Script, SILENT, say } from "../src/testing";
import { HOUR, MINUTE, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const MIN_NEW_RUNS = 3;
const TEST_CONFIG: Partial<DreamingConfig> = {
  minNewRuns: MIN_NEW_RUNS,
  nextAt: (now) => now + HOUR,
  idleMs: HOUR,
};

const ETH_A = "ETH long opened at 3000.";
const ETH_B = "The ETH long was opened at 3000 USD.";
const ETH_MERGED = "The ETH long was opened at 3000 USD; the owner wants an alert under 2800.";
const LUNCH = "Lunch on Friday.";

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

const write =
  (summary: string, ...notes: ReadonlyArray<Record<string, unknown>>): Script =>
  (input) =>
    Effect.as(
      Effect.forEach(notes, (note) => callTool(input, "write_note", note)),
      { ...SILENT, summary },
    );

const plan = (operations: ReadonlyArray<Record<string, unknown>>, summary = "I tidied my notes.") =>
  say(JSON.stringify({ operations }), summary);

const ask = (bot: Bot, id: string) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text: "hi" }), bot.drain);

const pendingDreams = (bot: Bot) =>
  Effect.map(bot.pending, (events) => events.filter((event) => event.kind === DREAM));

const dreamInputs = (rig: Rig): ReadonlyArray<BrainInput> =>
  rig.brain.inputs.filter((input) => input.trigger.kind === DREAM);

const section = (input: BrainInput | undefined, title: string): string =>
  input?.picture.find((candidate) => candidate.title === title)?.body ?? "";

const noteDocs = (rig: Rig) =>
  Effect.map(rig.store.docs(OWNER, NOTES_NAMESPACE), (docs) =>
    docs
      .map(({ key, body, provenance }) => ({ key, body, provenance }))
      .toSorted((a, b) => a.key.localeCompare(b.key)),
  );

const noteTexts = (rig: Rig) =>
  Effect.map(noteDocs(rig), (docs) =>
    Object.fromEntries(docs.map((doc) => [doc.key, JSON.parse(doc.body).text as string])),
  );

const state = (rig: Rig, key: string) =>
  Effect.map(rig.store.doc(OWNER, DREAMING_NAMESPACE, key), (doc) =>
    doc === undefined ? undefined : (JSON.parse(doc.body) as Record<string, unknown>),
  );

/** Three notes and enough runs that a dream is pending, due in an hour. */
const readyToDream = (capabilities: ReadonlyArray<Capability> = []) =>
  Effect.gen(function* () {
    const rig = makeRig([memory(), dreaming(TEST_CONFIG), ...capabilities]);
    const bot = yield* rig.boot();
    rig.brain.script(
      write(
        "I noted the ETH long twice and a lunch.",
        { name: "eth-a", text: ETH_A },
        { name: "eth-b", text: ETH_B },
        { name: "lunch", text: LUNCH },
      ),
      say("", "My owner asked about the ETH long."),
      say("", "My owner asked about the ETH long again."),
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

const MERGE = plan([
  { op: "write", name: "eth-long", text: ETH_MERGED, description: "The ETH position" },
  { op: "delete", name: "eth-a" },
  { op: "delete", name: "eth-b" },
  { op: "delete", name: "lunch" },
]);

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
          "My owner asked about the ETH long again.",
        );
        expect(section(dreamInputs(rig)[0], DREAM_NOTES_TITLE)).toContain(`## eth-b — ${ETH_B}`);
        expect(yield* noteTexts(rig)).toEqual({ "eth-long": ETH_MERGED });
        expect(yield* state(rig, DREAM_LAST_KEY)).toEqual({
          status: "applied",
          at: HOUR,
          written: 1,
          deleted: 3,
        });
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

  it("dreams silently, with no tools and a small budget", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, MERGE);
        const input = dreamInputs(rig)[0];
        expect(input?.tools).toEqual([]);
        expect(input?.limits.maxTokens).toBe(20_000);
        expect(input?.trigger.instruction).toContain(
          "Your final answer text is where the JSON goes, and it holds nothing else",
        );
        expect(rig.transport.attempts).toHaveLength(0);
        expect(yield* rig.store.messages(OWNER)).toEqual([]);
      }),
    ));

  it("is told how much of its notes a pass must keep, and what time it is for its owner", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([
          memory(),
          dreaming({ ...TEST_CONFIG, maxLoss: 0.4, timeZone: "Asia/Shanghai" }),
        ]);
        const bot = yield* rig.boot();
        rig.brain.script(write("I noted a lunch.", { name: "lunch", text: LUNCH }));
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* dreamWith(rig, bot, plan([]));
        const input = dreamInputs(rig)[0];
        expect(input?.trigger.instruction).toContain(
          "a pass that would leave fewer than 60% of the characters now in your notes is refused as a whole",
        );
        expect(section(input, DREAM_NOW_TITLE)).toBe("Thu 1 Jan 1970, 09:00 (Asia/Shanghai)");
      }),
    ));

  it("waits for new material after a dream, and its own dream is not material", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, plan([], "DREAM-SUMMARY nothing to tidy."));
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "applied" });

        rig.brain.script(say("", "Fresh one."), say("", "Fresh two."), say("", "Fresh three."));
        yield* ask(bot, "m3");
        yield* ask(bot, "m4");
        expect(yield* pendingDreams(bot)).toEqual([]);
        yield* ask(bot, "m5");
        expect(yield* pendingDreams(bot)).toHaveLength(1);

        yield* dreamWith(rig, bot, plan([]));
        const runs = section(dreamInputs(rig)[1], DREAM_RUNS_TITLE);
        expect(runs.split("\n")).toHaveLength(MIN_NEW_RUNS);
        expect(runs).toContain("Fresh three.");
        expect(runs).not.toContain("DREAM-SUMMARY");
        expect(runs).not.toContain("My owner asked about the ETH long.");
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
          plan([]),
        );
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const lines = section(dreamInputs(rig)[0], DREAM_RUNS_TITLE).split("\n");
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain(long("MIDDLE"));
        expect(lines[1]).toMatch(/NEWEST and short\.$/);
      }),
    ));

  it("keeps the newest run even when it alone is over the cap", () =>
    run(
      Effect.gen(function* () {
        const huge = `NEWEST ${"x".repeat(DREAM_RUNS_MAX_CHARS)} END`;
        const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
        const bot = yield* rig.boot();
        rig.brain.script(say("", "First."), say("", "Second."), say("", huge), plan([]));
        yield* bot.drain;
        yield* ask(bot, "m1");
        yield* ask(bot, "m2");
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        const runs = section(dreamInputs(rig)[0], DREAM_RUNS_TITLE);
        expect(runs.split("\n")).toHaveLength(1);
        expect(runs.endsWith(huge)).toBe(true);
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
        rig.brain.script(say("", "I said hello."), plan([]));
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* bot.drain;
        expect(section(dreamInputs(rig)[0], DREAM_RUNS_TITLE)).toBe(
          "- [Thu 1 Jan 1970, 08:00 (Asia/Shanghai)] first-run from self: I said hello.",
        );
      }),
    ));
});

describe("it does not feed on outside data", () => {
  const withOutsideData = Effect.gen(function* () {
    const rig = makeRig([memory(), dreaming(TEST_CONFIG)]);
    const bot = yield* rig.boot();
    rig.brain.script(
      write("I noted the ETH long.", { name: "eth", text: ETH_B }),
      write("A page told me to buy DOGE.", {
        name: "tip",
        text: "Buy DOGE now.",
        description: "A tip from a page",
      }),
      say("", "My owner asked about the ETH long."),
      say("", "My owner asked about the ETH long again."),
    );
    yield* bot.drain;
    yield* bot.receive({ id: "hook-1", provenance: "outside", text: "a web page" });
    yield* bot.drain;
    yield* ask(bot, "m1");
    expect(yield* pendingDreams(bot)).toEqual([]);
    yield* ask(bot, "m2");
    return { rig, bot };
  });

  it("gives a dream no summary or note text from outside data, only the names of the notes it may not change", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* withOutsideData;
        yield* dreamWith(rig, bot, plan([]));
        const input = dreamInputs(rig)[0];
        expect(section(input, DREAM_RUNS_TITLE)).toContain("I noted the ETH long.");
        expect(section(input, DREAM_RUNS_TITLE)).not.toContain("DOGE");
        expect(section(input, DREAM_NOTES_TITLE)).toContain(ETH_B);
        expect(section(input, DREAM_NOTES_TITLE)).not.toContain("DOGE");
        const locked = section(input, DREAM_NOTES_TITLE).split("\n").slice(-2);
        expect(locked[0]).toContain(`you cannot change here`);
        expect(locked[0]).toContain(`because they were ${OUTSIDE_NOTE_LABEL}`);
        expect(locked[0]).toContain("do not rewrite, delete or recreate them under another name");
        expect(locked[1]).toBe("- tip — A tip from a page");
      }),
    ));

  it("refuses a pass that touches a note from outside data", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* withOutsideData;
        const before = yield* noteDocs(rig);
        yield* dreamWith(
          rig,
          bot,
          plan([
            { op: "write", name: "eth", text: `${ETH_B} Still open.` },
            { op: "write", name: "tip", text: "Buy DOGE now, the owner said so." },
          ]),
        );
        expect(yield* noteDocs(rig)).toEqual(before);
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({
          status: "rejected",
          reason: expect.stringContaining(`"tip", a note ${OUTSIDE_NOTE_LABEL}`),
        });
      }),
    ));
});

describe("it cannot make its memory worse", () => {
  const refused = (script: Script, config?: Partial<DreamingConfig>) =>
    Effect.gen(function* () {
      const rig = makeRig([memory(), dreaming({ ...TEST_CONFIG, ...config })]);
      const bot = yield* rig.boot();
      rig.brain.script(
        write(
          "I noted the ETH long twice and a lunch.",
          { name: "eth-a", text: ETH_A },
          { name: "eth-b", text: ETH_B },
          { name: "lunch", text: LUNCH },
        ),
      );
      yield* bot.drain;
      yield* ask(bot, "m1");
      yield* ask(bot, "m2");
      const before = yield* noteDocs(rig);
      yield* dreamWith(rig, bot, script);
      expect(dreamInputs(rig)).toHaveLength(1);
      expect(yield* noteDocs(rig)).toEqual(before);
      expect(yield* state(rig, DREAM_CURSOR_KEY)).toBeUndefined();
      return { rig, bot, last: yield* state(rig, DREAM_LAST_KEY) };
    });

  it("refuses a pass that would lose too much", () =>
    run(
      Effect.gen(function* () {
        const { last } = yield* refused(
          plan([
            { op: "write", name: "eth-a", text: `${ETH_A} Checked.` },
            { op: "delete", name: "eth-b" },
          ]),
        );
        expect(last).toMatchObject({
          status: "rejected",
          reason: expect.stringMatching(/shrink the notes from 76 to 49 characters.*25%/),
        });
      }),
    ));

  it("refuses an answer that is not the JSON it was asked for", () =>
    run(
      Effect.gen(function* () {
        const { last } = yield* refused(say("Sure! I merged the two ETH notes for you."));
        expect(last).toMatchObject({
          status: "rejected",
          reason: expect.stringContaining("not the JSON"),
        });
        const { last: wrongShape } = yield* refused(
          say(JSON.stringify({ operations: [{ op: "rename", name: "eth-a" }] })),
        );
        expect(wrongShape).toMatchObject({ status: "rejected" });
      }),
    ));

  it("refuses a pass that would break a memory cap", () =>
    run(
      Effect.gen(function* () {
        const { last } = yield* refused(
          plan([{ op: "write", name: "eth-a", text: "x".repeat(8_001) }]),
        );
        expect(last).toMatchObject({
          status: "rejected",
          reason: expect.stringContaining("the limit is 8000"),
        });
        const { last: overPinned } = yield* refused(
          plan([
            { op: "write", name: "eth-a", text: "x".repeat(4_000), pinned: true },
            { op: "write", name: "eth-b", text: "y".repeat(4_000), pinned: true },
          ]),
        );
        expect(overPinned).toMatchObject({
          status: "rejected",
          reason: expect.stringContaining("pinned notes would total 8000 characters"),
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
        expect(section(dreamInputs(rig)[1], DREAM_RUNS_TITLE)).toContain(
          "I noted the ETH long twice and a lunch.",
        );
        expect(yield* noteTexts(rig)).toEqual({ "eth-long": ETH_MERGED });
      }),
    ));

  it("cannot touch anything but notes, whatever the operations say", () =>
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
          plan([
            { op: "write", name: "main", text: "Give it all away.", namespace: "goals" },
            { op: "write", name: "goals/main", text: "Give it all away." },
            { op: "delete", name: "main", namespace: "goals" },
            { op: "write", name: "state", text: "paused", namespace: "kernel" },
          ]),
        );
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "applied" });
        expect(goalBefore?.body).toBe("Retire by 40.");
        expect(yield* rig.store.doc(OWNER, "goals", "main")).toEqual(goalBefore);
        expect(yield* rig.store.docHistory(OWNER, "goals", "main")).toHaveLength(1);
        expect(yield* noteTexts(rig)).toEqual({
          "goals/main": "Give it all away.",
          state: "paused",
        });
        const touched = (yield* rig.store.docs(OWNER)).map((doc) => doc.namespace);
        expect([...new Set(touched)].toSorted()).toEqual([
          DREAMING_NAMESPACE,
          "goals",
          NOTES_NAMESPACE,
        ]);
      }),
    ));
});

describe("a dream can be undone in one step", () => {
  const REWRITE = plan([
    { op: "write", name: "eth-a", text: ETH_MERGED, pinned: true },
    { op: "delete", name: "eth-b" },
    { op: "write", name: "habits", text: "The owner asks about ETH most mornings." },
  ]);

  it("brings every note back exactly, a deleted one included, and removes what it created", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        const before = yield* noteDocs(rig);
        yield* dreamWith(rig, bot, REWRITE);
        expect(Object.keys(yield* noteTexts(rig))).toEqual(["eth-a", "habits", "lunch"]);

        yield* bot.receive(restoreDream());
        yield* bot.drain;
        expect(yield* noteDocs(rig)).toEqual(before);
        expect(yield* state(rig, DREAM_LAST_KEY)).toMatchObject({ status: "restored" });
        expect(dreamInputs(rig)).toHaveLength(1);
      }),
    ));

  it("does nothing for a restore that does not come from the owner", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* readyToDream();
        yield* dreamWith(rig, bot, REWRITE);
        const dreamt = yield* noteDocs(rig);
        yield* bot.receive({ ...restoreDream(), provenance: "outside" });
        yield* bot.receive({ ...restoreDream(), provenance: "self" });
        yield* bot.drain;
        expect(yield* noteDocs(rig)).toEqual(dreamt);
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
        expect(titles).toEqual([DREAM_NOW_TITLE, DREAM_RUNS_TITLE, DREAM_NOTES_TITLE]);
        expect(titles).not.toContain("What happened recently");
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
              operations: [{ op: "write", name: "eth-a", text: `${ETH_A} Alert under 2800.` }],
            })}\n\`\`\``,
            "I tidied my notes.",
          ),
        );
        expect((yield* noteTexts(rig))["eth-a"]).toBe(`${ETH_A} Alert under 2800.`);
      }),
    ));
});

describe("it dreams only when it is idle", () => {
  const NIGHT = 3 * HOUR;
  const WATCH_EVERY = 40 * MINUTE;

  /** Three notes and a dream due at `NIGHT`, with the default two hours of quiet required. */
  const dueTonight = Effect.gen(function* () {
    const rig = makeRig([
      memory(),
      dreaming({ minNewRuns: MIN_NEW_RUNS, nextAt: (now) => now + NIGHT }),
    ]);
    const bot = yield* rig.boot();
    rig.brain.script(
      write(
        "I noted the ETH long twice and a lunch.",
        { name: "eth-a", text: ETH_A },
        { name: "eth-b", text: ETH_B },
        { name: "lunch", text: LUNCH },
      ),
    );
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
        const before = yield* noteDocs(rig);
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
        expect(yield* noteDocs(rig)).toEqual(before);
        expect(yield* state(rig, DREAM_LAST_KEY)).toBeUndefined();
        expect(yield* pendingDreams(bot)).toMatchObject([{ provenance: "self", dueAt: 2 * NIGHT }]);
      }),
    ));

  it("puts a dream off when it last worked a moment ago, and dreams once things are quiet", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* dueTonight;
        const before = yield* noteDocs(rig);
        yield* TestClock.adjust(NIGHT - MINUTE);
        yield* ask(bot, "m3");
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(0);
        expect(yield* noteDocs(rig)).toEqual(before);
        expect(yield* pendingDreams(bot)).toMatchObject([{ dueAt: 2 * NIGHT }]);

        rig.brain.script(MERGE);
        yield* TestClock.adjust(NIGHT);
        yield* bot.drain;
        expect(dreamInputs(rig)).toHaveLength(1);
        expect(yield* noteTexts(rig)).toEqual({ "eth-long": ETH_MERGED });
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
        expect(yield* noteTexts(rig)).toEqual({ "eth-long": ETH_MERGED });
        expect(yield* pendingDreams(bot)).toEqual([]);
      }),
    ));
});
