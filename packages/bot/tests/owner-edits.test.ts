import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { type Change, MESSAGE, type RunRecord, ZERO_USAGE } from "../src";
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

const file = (
  path: string,
  content: string,
  provenance: "self" | "owner",
  updatedAt: number,
): Change => ({
  _tag: "FilePut",
  file: { owner: OWNER, path, content, size: content.length, provenance, updatedAt },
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
  it("is told which task its owner removed, paused, resumed or ended", () =>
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
        expect(seen).toContain("- ended task [t3]");
        expect(seen).toContain("set again a task they removed or paused");
      }),
    ));

  it("is told once of every file its owner edited or removed since its last run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), ownerEdits()]);
        yield* rig.store.commit([
          file("memory/weekly.md", "A summary every Sunday.", "self", 0),
          file("memory/currency.md", "Thinks in EUR.", "self", 0),
        ]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(edits(rig)).toBeUndefined();

        yield* TestClock.adjust(HOUR);
        yield* rig.store.commit([
          { _tag: "FileDelete", owner: OWNER, path: "memory/weekly.md" },
          removals(HOUR, { file: "memory/weekly.md", text: "" }),
          file("memory/currency.md", "Thinks in CHF.", "owner", HOUR),
        ]);
        yield* TestClock.adjust(HOUR);
        rig.brain.script(say("Noted."));
        yield* ask(bot, "m1");
        const seen = edits(rig) ?? "";
        expect(seen).toContain("- deleted your file memory/weekly.md");
        expect(seen).toContain("- wrote or edited your file memory/currency.md");

        yield* TestClock.adjust(HOUR);
        rig.brain.script(say("Nothing."));
        yield* ask(bot, "m2");
        expect(edits(rig)).toBeUndefined();
      }),
    ));

  it("is told of an edit its owner made while the run before was going", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), ownerEdits()]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* rig.store.commit([
          {
            _tag: "RunPut",
            run: {
              id: "look-around",
              owner: OWNER,
              kind: "wake",
              thread: "main",
              provenance: "self",
              eventIds: [],
              startedAt: 2 * HOUR,
              endedAt: 4 * HOUR,
              status: "ok",
              usage: ZERO_USAGE,
              toolCalls: [],
              messageIds: [],
              summary: "",
            },
          },
          file("memory/views.md", "ETH under 15%.", "owner", 3 * HOUR),
        ]);
        yield* TestClock.adjust(5 * HOUR);
        rig.brain.script(say("Ok."));
        yield* ask(bot, "m1");
        expect(edits(rig)).toContain("- wrote or edited your file memory/views.md");
      }),
    ));

  it("still tells a conversation what changed when only a private exchange ran in between", () =>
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
          removals(HOUR, { file: "memory/weekly.md", text: "" }),
          unseen("private-1", MESSAGE, { provenance: "owner", private: true }),
        ]);
        yield* TestClock.adjust(2 * HOUR);
        rig.brain.script(say("Noted."));
        yield* ask(bot, "m1");
        expect(edits(rig)).toContain("memory/weekly.md");
      }),
    ));
});
