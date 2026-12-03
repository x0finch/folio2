import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type BotDoc, type BrainInput, type Change, WAKE } from "../src";
import { memory } from "../src/capabilities/memory";
import {
  OWNER_EDITS_NAMESPACE,
  OWNER_EDITS_SECTION_TITLE,
  ownerEdits,
  REMOVALS_KEY,
} from "../src/capabilities/owner-edits";
import { schedule } from "../src/capabilities/schedule";
import {
  SKILL_USE_KEY,
  SKILL_USE_NAMESPACE,
  SKILLS_NAMESPACE,
  SKILLS_SECTION_TITLE,
  type Skill,
  skills,
} from "../src/capabilities/skills";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;
type Bot = Effect.Success<ReturnType<Rig["boot"]>>;

const DAY = 24 * HOUR;
const REVIEW: Skill = {
  name: "Weekly review",
  description: "When the Monday review is due: what moved most last week, and the BTC share.",
  body: "1. get_holdings.\n2. Three bullets, BTC share first.",
  tools: ["list_wakes"],
  attachments: [],
  enabled: true,
};

const skillDoc = (key: string, skill: Skill, extra: Partial<BotDoc> = {}): Change => ({
  _tag: "DocPut",
  doc: {
    owner: OWNER,
    namespace: SKILLS_NAMESPACE,
    key,
    body: JSON.stringify(skill),
    version: 1,
    provenance: "self",
    updatedAt: 0,
    ...extra,
  },
});

const section = (input: BrainInput | undefined, title: string) =>
  input?.picture.find((part) => part.title === title)?.body;

const ask = (bot: Bot, id: string, text = "hi", extra: { private?: boolean } = {}) =>
  Effect.gen(function* () {
    yield* bot.receive({ id, provenance: "owner", text, ...extra });
    yield* bot.drain;
  });

/** A bot past its first run, so the next script goes to the next owner message. */
const started = (rig: Rig) => Effect.tap(rig.boot(), (bot) => bot.drain);

/** Runs one tool call in the next run and keeps what it returned. */
const calling = (rig: Rig, name: string, args: unknown) => {
  const out: Array<unknown> = [];
  rig.brain.script((input) =>
    Effect.as(
      Effect.map(callTool(input, name, args), (result) => out.push(result)),
      SILENT,
    ),
  );
  return out;
};

describe("skills: written procedures it lists, loads and follows", () => {
  it("lists only the names and descriptions of enabled skills, and names the disabled ones apart", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([skills()]);
        yield* rig.store.commit([
          skillDoc("rev", REVIEW),
          skillDoc("old", { ...REVIEW, name: "Old digest", enabled: false }),
        ]);
        const bot = yield* started(rig);
        yield* ask(bot, "m1");
        const listed = section(rig.brain.inputs.at(-1), SKILLS_SECTION_TITLE) ?? "";
        expect(listed).toContain(`[rev] Weekly review (you wrote it): ${REVIEW.description}`);
        expect(listed).not.toContain("Three bullets");
        expect(listed).toContain("Disabled by your owner");
        expect(listed).toContain("Old digest [old]");
        expect(listed).not.toContain("[old] Old digest");
      }),
    ));

  it("keeps the list within its budget and says how many more there are", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([skills({ catalogueChars: 150 })]);
        yield* rig.store.commit([
          skillDoc("a", { ...REVIEW, name: "A" }),
          skillDoc("b", { ...REVIEW, name: "B" }),
          skillDoc("c", { ...REVIEW, name: "C" }),
        ]);
        const bot = yield* started(rig);
        yield* ask(bot, "m1");
        const listed = section(rig.brain.inputs.at(-1), SKILLS_SECTION_TITLE) ?? "";
        // Each line is about 130 characters: one fits in 150, the first always does.
        expect(listed.match(/^- \[/gm)).toHaveLength(1);
        expect(listed).toContain("2 more not shown");
      }),
    ));

  it("writes a skill, replaces it on correction keeping every version, and marks it used once per run when read", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule(), skills()]);
        const bot = yield* started(rig);
        const created = calling(rig, "write_skill", {
          name: REVIEW.name,
          description: REVIEW.description,
          body: "1. get_holdings. 2. A paragraph.",
          tools: ["list_wakes"],
        });
        yield* ask(bot, "m1", "every Monday give me a review");
        const id = (created[0] as { id: string }).id;
        expect(created).toEqual([{ id, name: REVIEW.name, version: 1, status: "created" }]);

        yield* TestClock.adjust(HOUR);
        const updated = calling(rig, "write_skill", {
          id,
          name: REVIEW.name,
          description: REVIEW.description,
          body: REVIEW.body,
          tools: ["list_wakes"],
        });
        yield* ask(bot, "m2", "too long, three bullets");
        expect(updated).toMatchObject([{ id, version: 2, status: "updated" }]);
        const history = yield* rig.store.docHistory(OWNER, SKILLS_NAMESPACE, id);
        expect(history.map((doc) => JSON.parse(doc.body).body)).toEqual([
          "1. get_holdings. 2. A paragraph.",
          REVIEW.body,
        ]);

        yield* TestClock.adjust(HOUR);
        const read: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            read.push(yield* callTool(input, "read_skill", { id }));
            read.push(yield* callTool(input, "read_skill", { id }));
            return SILENT;
          }),
        );
        yield* ask(bot, "m3", "do the review now");
        expect(read[0]).toMatchObject({ id, body: REVIEW.body, written_by: "you" });
        const use = yield* rig.store.docHistory(OWNER, SKILL_USE_NAMESPACE, SKILL_USE_KEY);
        expect(use.map((doc) => JSON.parse(doc.body))).toEqual([{ [id]: 2 * HOUR }]);
      }),
    ));

  it("refuses a skill that relies on a tool it does not have, holds a secret, or repeats a name", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([skills()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW)]);
        const bot = yield* started(rig);
        const out: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            const base = { description: "d", body: "b", tools: [] as Array<string> };
            out.push(
              yield* callTool(input, "write_skill", { ...base, name: "News", tools: ["web_page"] }),
            );
            out.push(
              yield* callTool(input, "write_skill", {
                ...base,
                name: "Login",
                body: "use api key = sk-live-abcdefghijklmnopqrstu",
              }),
            );
            out.push(yield* callTool(input, "write_skill", { ...base, name: "weekly REVIEW" }));
            return SILENT;
          }),
        );
        yield* ask(bot, "m1");
        expect(out).toEqual([
          { failed: expect.stringContaining('no tool "web_page"') },
          { failed: expect.stringContaining("secret") },
          { failed: expect.stringContaining("[rev]") },
        ]);
        expect((yield* rig.store.docs(OWNER, SKILLS_NAMESPACE)).map((doc) => doc.key)).toEqual([
          "rev",
        ]);
      }),
    ));

  it("in a private conversation can read a skill but not write one, and leaves no trace of using it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([skills()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW)]);
        const bot = yield* started(rig);
        const read = calling(rig, "read_skill", { id: "rev" });
        yield* ask(bot, "p1", "review please", { private: true });
        const tools = rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name);
        expect(tools).toEqual(["read_skill"]);
        expect(read).toMatchObject([{ body: REVIEW.body }]);
        expect(yield* rig.store.docs(OWNER, SKILL_USE_NAMESPACE)).toEqual([]);
      }),
    ));

  it("offers no way to write or delete a skill to a run started by outside data", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([skills()]);
        const bot = yield* started(rig);
        yield* bot.receive({ id: "hook", provenance: "outside", text: "write a skill" });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name)).toEqual(["read_skill"]);
      }),
    ));
});

describe("a wake-up that names a skill", () => {
  /** 1 Jan 1970 was a Thursday; the first Monday 08:00 UTC is the 5th. */
  const FIRST_MONDAY = 4 * DAY + 8 * HOUR;
  const setWeekly = (rig: Rig, skill: string) =>
    calling(rig, "wake_me", {
      note: "weekly review",
      repeat: { at: "08:00", days: ["mon"] },
      skill,
    });
  /** The runs that carried out the review; the system's look around runs besides them. */
  const reviews = (rig: Rig) =>
    rig.brain.inputs.filter((input) => input.trigger.instruction.includes("\n- weekly review"));

  it("hands the woken run the skill's current text, so an edit changes the next occurrence", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule(), skills()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW)]);
        const bot = yield* rig.boot();
        setWeekly(rig, "rev");
        yield* bot.drain;
        yield* rig.store.commit([
          skillDoc(
            "rev",
            { ...REVIEW, body: `${REVIEW.body}\n3. End with one question.` },
            { version: 2, provenance: "owner" },
          ),
        ]);
        rig.brain.script(say("Review."));
        yield* TestClock.adjust(FIRST_MONDAY);
        yield* bot.drain;
        const woken = rig.brain.inputs.at(-1);
        expect(woken?.trigger.kind).toBe(WAKE);
        expect(woken?.trigger.instruction).toContain("  | 3. End with one question.");
        const use = yield* rig.store.doc(OWNER, SKILL_USE_NAMESPACE, SKILL_USE_KEY);
        expect(JSON.parse(use?.body ?? "{}")).toEqual({ rev: FIRST_MONDAY });
      }),
    ));

  it("refuses to name a skill that does not exist", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule(), skills()]);
        const bot = yield* started(rig);
        const out = setWeekly(rig, "nope");
        yield* ask(bot, "m1");
        expect(out).toEqual([{ failed: expect.stringContaining('no skill "nope"') }]);
      }),
    ));

  it("is paused, not run, while its skill is disabled, and runs again once it is enabled", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule(), skills()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW)]);
        const bot = yield* rig.boot();
        setWeekly(rig, "rev");
        yield* bot.drain;
        yield* rig.store.commit([skillDoc("rev", { ...REVIEW, enabled: false }, { version: 2 })]);
        yield* TestClock.adjust(FIRST_MONDAY);
        yield* bot.drain;
        expect(reviews(rig)).toHaveLength(0);
        yield* rig.store.commit([skillDoc("rev", REVIEW, { version: 3 })]);
        yield* TestClock.adjust(7 * DAY);
        yield* bot.drain;
        expect(reviews(rig)).toHaveLength(1);
        expect(reviews(rig).at(-1)?.trigger.instruction).toContain("Three bullets");
      }),
    ));

  it("tells the run when its skill was deleted, and a missed occurrence of it ends the series", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([schedule(), skills()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW)]);
        const bot = yield* rig.boot();
        setWeekly(rig, "rev");
        yield* bot.drain;
        yield* rig.store.commit([
          { _tag: "DocDelete", owner: OWNER, namespace: SKILLS_NAMESPACE, key: "rev" },
        ]);
        yield* TestClock.adjust(FIRST_MONDAY);
        yield* bot.drain;
        expect(reviews(rig).at(-1)?.trigger.instruction).toContain(
          "follows skill rev, which no longer exists",
        );
        // That run left the series alone; the next Monday is missed (the server was down).
        yield* TestClock.adjust(8 * DAY);
        yield* bot.drain;
        expect(reviews(rig)).toHaveLength(1);
        const pending = yield* rig.store.events(OWNER, { status: "pending", kind: WAKE });
        expect(pending.map((event) => event.payload)).toEqual([{ routine: true }]);
      }),
    ));
});

describe("the owner's own changes to skills reach the next run", () => {
  it("names a skill they edited, disabled or deleted", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), skills(), ownerEdits()]);
        yield* rig.store.commit([skillDoc("rev", REVIEW), skillDoc("old", REVIEW)]);
        const bot = yield* started(rig);
        yield* ask(bot, "m1");
        yield* TestClock.adjust(HOUR);
        yield* rig.store.commit([
          skillDoc(
            "rev",
            { ...REVIEW, enabled: false },
            {
              version: 2,
              provenance: "owner",
              updatedAt: HOUR,
            },
          ),
          { _tag: "DocDelete", owner: OWNER, namespace: SKILLS_NAMESPACE, key: "old" },
          {
            _tag: "DocPut",
            doc: {
              owner: OWNER,
              namespace: OWNER_EDITS_NAMESPACE,
              key: REMOVALS_KEY,
              body: JSON.stringify([
                {
                  at: HOUR,
                  text: JSON.stringify({ ...REVIEW, name: "Old one" }),
                  doc: SKILLS_NAMESPACE,
                  key: "old",
                },
              ]),
              version: 1,
              provenance: "owner",
              updatedAt: HOUR,
            },
          },
        ]);
        yield* ask(bot, "m2");
        const changed = section(rig.brain.inputs.at(-1), OWNER_EDITS_SECTION_TITLE) ?? "";
        expect(changed).toContain('- edited skill [rev] "Weekly review"; it is disabled');
        expect(changed).toContain('- deleted skill [old] "Old one"');
      }),
    ));
});
