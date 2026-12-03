import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type BotMemory, type Change, MESSAGE, type RunRecord, ZERO_USAGE } from "../src";
import { DREAM } from "../src/capabilities/dreaming";
import { GOALS_KEY, GOALS_NAMESPACE } from "../src/capabilities/goals";
import { memory } from "../src/capabilities/memory";
import {
  OWNER_EDITS_NAMESPACE,
  OWNER_EDITS_SECTION_TITLE,
  ownerEdits,
  REMOVALS_KEY,
  type Removal,
} from "../src/capabilities/owner-edits";
import { say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const kept = (id: string, text: string, extra: Partial<BotMemory> = {}): BotMemory => ({
  id,
  owner: OWNER,
  text,
  source: "owner",
  importance: 4,
  provenance: "self",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

const ownerDoc = (namespace: string, key: string, body: string, updatedAt: number): Change => ({
  _tag: "DocPut",
  doc: { owner: OWNER, namespace, key, body, version: 1, provenance: "owner", updatedAt },
});

const removals = (at: number, ...removed: ReadonlyArray<Omit<Removal, "at">>): Change =>
  ownerDoc(
    OWNER_EDITS_NAMESPACE,
    REMOVALS_KEY,
    JSON.stringify(removed.map((removal) => ({ at, ...removal }))),
    at,
  );

const edits = (rig: Rig) =>
  rig.brain.inputs.at(-1)?.picture.find((section) => section.title === OWNER_EDITS_SECTION_TITLE)
    ?.body;

const ask = (bot: Effect.Success<ReturnType<Rig["boot"]>>, id: string) =>
  Effect.gen(function* () {
    yield* bot.receive({ id, provenance: "owner", text: "anything new?" });
    yield* bot.drain;
  });

describe("it learns what its owner changed while it was not running", () => {
  it("is told which task its owner removed, paused or resumed, and which ended with its memory", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), ownerEdits()]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* rig.store.commit([
          removals(
            HOUR,
            { task: "t1", change: "removed", text: "send the weekly summary" },
            { task: "t2", change: "paused", text: "ETH report" },
            { task: "t3", change: "ended", text: "check the Aave value" },
          ),
        ]);
        rig.brain.script(say("Noted."));
        yield* ask(bot, "m1");
        const seen = edits(rig) ?? "";
        expect(seen).toContain("- removed task [t1]: send the weekly summary");
        expect(seen).toContain("- paused task [t2]: ETH report");
        expect(seen).toContain("- ended, with the memory it served, task [t3]");
        expect(seen).toContain("set again a task they removed or paused");
      }),
    ));

  it("is told once of every memory and document its owner edited or removed since its last run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), ownerEdits()]);
        yield* rig.store.commit([
          { _tag: "MemoryPut", memory: kept("weekly", "Owner wants a summary every Sunday.") },
          { _tag: "MemoryPut", memory: kept("eur", "Owner thinks in EUR.") },
        ]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(edits(rig)).toBeUndefined();

        yield* TestClock.adjust(HOUR);
        yield* rig.store.commit([
          { _tag: "MemoryDelete", owner: OWNER, id: "weekly" },
          removals(HOUR, { memory: "weekly", text: "Owner wants a summary every Sunday." }),
          {
            _tag: "MemoryPut",
            memory: kept("eur", "Owner thinks in CHF.", { provenance: "owner", updatedAt: HOUR }),
          },
          ownerDoc(GOALS_NAMESPACE, GOALS_KEY, "Retire by 2040.", HOUR),
        ]);
        yield* TestClock.adjust(HOUR);
        rig.brain.script(say("Noted."));
        yield* ask(bot, "m1");
        const seen = edits(rig) ?? "";
        expect(seen).toContain("[weekly]: Owner wants a summary every Sunday.");
        expect(seen).toContain("[eur]: Owner thinks in CHF.");
        expect(seen).toContain(GOALS_NAMESPACE);

        yield* TestClock.adjust(HOUR);
        rig.brain.script(say("Nothing."));
        yield* ask(bot, "m2");
        expect(edits(rig)).toBeUndefined();
      }),
    ));

  it("still tells a conversation what changed when only a dream or a private exchange ran in between", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), ownerEdits()]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        const unseen = (id: string, kind: string, extra: Partial<RunRecord> = {}): Change => ({
          _tag: "RunPut",
          run: {
            id,
            owner: OWNER,
            kind,
            thread: "main",
            provenance: "self",
            eventIds: [],
            startedAt: 2 * HOUR,
            endedAt: 2 * HOUR,
            status: "ok",
            usage: ZERO_USAGE,
            toolCalls: [],
            messageIds: [],
            summary: "",
            ...extra,
          },
        });
        yield* rig.store.commit([
          removals(HOUR, { memory: "weekly", text: "Owner wants a summary every Sunday." }),
          unseen("dream-1", DREAM),
          unseen("private-1", MESSAGE, { provenance: "owner", private: true }),
        ]);
        yield* TestClock.adjust(2 * HOUR);
        rig.brain.script(say("Noted."));
        yield* ask(bot, "m1");
        expect(edits(rig)).toContain("[weekly]");
      }),
    ));
});
