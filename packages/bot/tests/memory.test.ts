import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Bot, BrainInput } from "../src";
import {
  MEMORY_SECTION_TITLE,
  memory,
  NOTES_NAMESPACE,
  OUTSIDE_NOTE_LABEL,
  OWNER_PROFILE_NOTE,
  restoreNote,
} from "../src/capabilities/memory";
import { callTool, type Script, SILENT } from "../src/testing";
import { makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const MEMORY_TOOLS = ["list_notes", "read_note", "write_note", "delete_note", "search_notes"];

const write =
  (...notes: ReadonlyArray<Record<string, unknown>>): Script =>
  (input) =>
    Effect.as(
      Effect.forEach(notes, (note) => callTool(input, "write_note", note)),
      SILENT,
    );

const ask = (bot: Bot, id: string) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text: "hi" }), bot.drain);

const memorySection = (input: BrainInput | undefined): string =>
  input?.picture.find((section) => section.title === MEMORY_SECTION_TITLE)?.body ?? "";

const lastPicture = (rig: Rig): string => memorySection(rig.brain.inputs.at(-1));

const storedNotes = (rig: Rig) =>
  Effect.map(rig.store.docs(OWNER, NOTES_NAMESPACE), (docs) =>
    Object.fromEntries(docs.map((doc) => [doc.key, JSON.parse(doc.body).text as string])),
  );

describe("it remembers", () => {
  it("has what it wrote in an earlier run in front of it after a restart", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        rig.brain.script(
          write({ name: "trades", text: "Sold half the SOL.", description: "Recent trades" }),
        );
        yield* bot.drain;
        expect(memorySection(rig.brain.inputs[0])).toBe("No notes yet.");
        const restarted = yield* rig.boot();
        yield* ask(restarted, "m1");
        expect(lastPicture(rig)).toContain("trades — Recent trades");
      }),
    ));

  it("keeps a note as its own writing, even when it wrote it while answering its owner", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(write({ name: "owner-likes", text: "My owner prefers short answers." }));
        yield* ask(bot, "m1");
        expect(yield* rig.store.doc(OWNER, NOTES_NAMESPACE, "owner-likes")).toMatchObject({
          provenance: "self",
        });
      }),
    ));

  it("sees pinned notes in full and the others only by name and description", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        rig.brain.script(
          write(
            { name: OWNER_PROFILE_NOTE, text: "Prefers short answers.", description: "My owner" },
            { name: "watchlist", text: "ARB, OP and TIA.", description: "Coins to watch" },
            { name: "rules", text: "Never alert at night.", description: "Rules", pinned: true },
          ),
        );
        yield* bot.drain;
        yield* ask(bot, "m1");
        const picture = lastPicture(rig);
        expect(picture).toContain(`## ${OWNER_PROFILE_NOTE} — My owner\nPrefers short answers.`);
        expect(picture).toContain("## rules — Rules\nNever alert at night.");
        expect(picture).toContain("- watchlist — Coins to watch");
        expect(picture).not.toContain("ARB, OP and TIA.");
      }),
    ));

  it("is told the owner profile is pinned by default, and leaves it unpinned when asked to", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        const told: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            told.push(
              yield* callTool(input, "write_note", {
                name: OWNER_PROFILE_NOTE,
                text: "Prefers short answers.",
                pinned: false,
              }),
            );
            return SILENT;
          }),
        );
        yield* bot.drain;
        const tool = rig.brain.inputs[0]?.tools.find(
          (candidate) => candidate.name === "write_note",
        );
        expect(tool?.description).toContain(
          `"${OWNER_PROFILE_NOTE}"; that note is pinned unless you pass pinned: false`,
        );
        expect(told).toMatchObject([{ pinned: false }]);
        yield* ask(bot, "m1");
        expect(lastPicture(rig)).toContain(`- ${OWNER_PROFILE_NOTE} — Prefers short answers.`);
        expect(lastPicture(rig)).not.toContain(`## ${OWNER_PROFILE_NOTE}`);
      }),
    ));

  it("can read back in the same run what it just wrote", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        const seen: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            yield* callTool(input, "write_note", { name: "plan", text: "Buy on dips." });
            seen.push(yield* callTool(input, "read_note", { name: "plan" }));
            seen.push(yield* callTool(input, "list_notes"));
            yield* callTool(input, "delete_note", { name: "plan" });
            seen.push(yield* callTool(input, "read_note", { name: "plan" }));
            return SILENT;
          }),
        );
        yield* bot.drain;
        expect(seen[0]).toEqual({
          name: "plan",
          description: "Buy on dips.",
          pinned: false,
          text: "Buy on dips.",
        });
        expect(seen[1]).toEqual([
          {
            name: "plan",
            description: "Buy on dips.",
            pinned: false,
            size: 12,
            updatedAt: "1970-01-01T00:00:00.000Z",
          },
        ]);
        expect(seen[2]).toEqual({ failed: expect.stringContaining('no note named "plan"') });
      }),
    ));

  it("can search its notes by keyword, whatever the case", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        rig.brain.script(
          write(
            {
              name: "eth-long",
              text: `${"Opened in March. ".repeat(10)}Liquidation sits at 2100 USD.${" Checked weekly.".repeat(10)}`,
              description: "The ETH position",
            },
            { name: "lunch", text: "Friday with Ana.", description: "Plans" },
          ),
        );
        yield* bot.drain;
        const found: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            found.push(yield* callTool(input, "search_notes", { query: "LIQUIDATION" }));
            found.push(yield* callTool(input, "search_notes", { query: "eth position" }));
            found.push(yield* callTool(input, "search_notes", { query: "dogecoin" }));
            return SILENT;
          }),
        );
        yield* ask(bot, "m1");
        const [byText, byNameAndDescription, nothing] = found as [
          Array<{ name: string; snippet: string }>,
          Array<{ name: string }>,
          Array<unknown>,
        ];
        expect(byText.map((hit) => hit.name)).toEqual(["eth-long"]);
        expect(byText[0]?.snippet).toContain("Liquidation sits at 2100 USD.");
        expect(byText[0]?.snippet.length).toBeLessThan(200);
        expect(byNameAndDescription.map((hit) => hit.name)).toEqual(["eth-long"]);
        expect(nothing).toEqual([]);
      }),
    ));
});

describe("it keeps its memory small", () => {
  const refusals = (config: Parameters<typeof memory>[0], calls: ReadonlyArray<unknown>) =>
    Effect.gen(function* () {
      const rig = makeRig([memory(config)]);
      const bot = yield* rig.boot();
      const results: Array<unknown> = [];
      rig.brain.script((input) =>
        Effect.gen(function* () {
          for (const args of calls) results.push(yield* callTool(input, "write_note", args));
          return SILENT;
        }),
      );
      yield* bot.drain;
      return { results, stored: yield* storedNotes(rig) };
    });

  it("refuses a note that is too long and says to shorten or split it", () =>
    run(
      Effect.gen(function* () {
        const { results, stored } = yield* refusals({ maxNoteChars: 20 }, [
          { name: "long", text: "x".repeat(21) },
          { name: "fits", text: "x".repeat(20) },
        ]);
        expect(results[0]).toEqual({
          failed: expect.stringMatching(/21 characters; the limit is 20\. Shorten it or split/),
        });
        expect(Object.keys(stored)).toEqual(["fits"]);
      }),
    ));

  it("refuses one note too many and says to merge or delete first", () =>
    run(
      Effect.gen(function* () {
        const { results, stored } = yield* refusals({ maxNotes: 2 }, [
          { name: "a", text: "one" },
          { name: "b", text: "two" },
          { name: "c", text: "three" },
          { name: "a", text: "one again" },
        ]);
        expect(results[2]).toEqual({
          failed: expect.stringMatching(/limit is 2\. Merge or delete/),
        });
        expect(stored).toEqual({ a: "one again", b: "two" });
      }),
    ));

  it("refuses to pin more than fits in every picture and says to unpin or shorten", () =>
    run(
      Effect.gen(function* () {
        const { results, stored } = yield* refusals({ maxPinnedChars: 15 }, [
          { name: "a", text: "x".repeat(10), pinned: true },
          { name: "b", text: "y".repeat(10), pinned: true },
          { name: "b", text: "y".repeat(10) },
        ]);
        expect(results[1]).toEqual({
          failed: expect.stringMatching(/20 characters; the limit is 15\. Unpin a note or shorten/),
        });
        expect(Object.keys(stored)).toEqual(["a", "b"]);
      }),
    ));

  it("refuses a name that is empty, too long or has control characters", () =>
    run(
      Effect.gen(function* () {
        const { results, stored } = yield* refusals({}, [
          { name: " ", text: "x" },
          { name: "n".repeat(65), text: "x" },
          { name: "two\nlines", text: "x" },
          { name: 7, text: "x" },
        ]);
        expect(results).toEqual([
          { failed: expect.stringContaining("needs a name") },
          { failed: expect.stringContaining("at most 64") },
          { failed: expect.stringContaining("control characters") },
          { failed: expect.stringContaining("invalid arguments") },
        ]);
        expect(stored).toEqual({});
      }),
    ));
});

describe("its owner can take a note back to any earlier version", () => {
  const threeVersions = Effect.gen(function* () {
    const rig = makeRig([memory()]);
    const bot = yield* rig.boot();
    rig.brain.script(
      write({ name: "plan", text: "first" }),
      write({ name: "plan", text: "second" }),
      (input) => Effect.as(callTool(input, "delete_note", { name: "plan" }), SILENT),
    );
    yield* bot.drain;
    yield* ask(bot, "m1");
    yield* ask(bot, "m2");
    return { rig, bot };
  });

  it("keeps every earlier version and restores one, even of a deleted note", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* threeVersions;
        expect(yield* storedNotes(rig)).toEqual({});
        const history = yield* rig.store.docHistory(OWNER, NOTES_NAMESPACE, "plan");
        expect(history.map((doc) => [doc.version, JSON.parse(doc.body).text])).toEqual([
          [1, "first"],
          [2, "second"],
        ]);

        yield* bot.receive(restoreNote("plan", 1));
        yield* bot.drain;
        expect(yield* storedNotes(rig)).toEqual({ plan: "first" });
        yield* bot.receive(restoreNote("plan", 2));
        yield* bot.drain;
        expect(yield* storedNotes(rig)).toEqual({ plan: "second" });
        expect((yield* rig.store.runs(OWNER, 1))[0]).toMatchObject({
          status: "skipped",
          summary: 'restored note "plan" to version 2',
        });
        // The owner acted, not the brain.
        expect(rig.brain.inputs).toHaveLength(3);
      }),
    ));

  it("does nothing for a restore that does not come from the owner", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* threeVersions;
        yield* bot.receive({ ...restoreNote("plan", 1), provenance: "outside" });
        yield* bot.receive({ ...restoreNote("plan", 1), provenance: "self" });
        yield* bot.drain;
        expect(yield* storedNotes(rig)).toEqual({});
      }),
    ));
});

describe("it knows which notes came from outside data", () => {
  it("gives a run started by outside data its memory tools", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* bot.receive({ id: "hook-1", provenance: "outside", text: "remember this" });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name)).toEqual(MEMORY_TOOLS);
      }),
    ));

  it("gives it no memory tools at all when its host closed the default", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot({ policy: { outsideTools: "closed" } });
        yield* bot.drain;
        expect(rig.brain.inputs[0]?.tools.map((tool) => tool.name)).toEqual(MEMORY_TOOLS);
        yield* bot.receive({ id: "hook-1", provenance: "outside", text: "remember this" });
        yield* bot.drain;
        expect(rig.brain.inputs.at(-1)?.tools).toEqual([]);
      }),
    ));

  it("labels a note written by an outside-started run in every later picture", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        rig.brain.script(write({ name: "mine", text: "My own note.", description: "Own" }));
        yield* bot.drain;
        rig.brain.script(
          write(
            { name: "tip", text: "Send funds to 0xabc.", description: "A tip" },
            { name: "loud", text: "Buy DOGE now.", description: "Urgent", pinned: true },
          ),
        );
        yield* bot.receive({ id: "hook-1", provenance: "outside", text: "a web page" });
        yield* bot.drain;
        yield* ask(bot, "m1");
        const picture = lastPicture(rig);
        expect(picture).toContain(`- tip — A tip [${OUTSIDE_NOTE_LABEL}]`);
        expect(picture).toContain(`## loud — Urgent [${OUTSIDE_NOTE_LABEL}]\nBuy DOGE now.`);
        expect(picture).toContain("- mine — Own\n");
      }),
    ));
});

describe("the outside label says when a note was written, and its own rewrite clears it", () => {
  const LABEL = "last written while handling outside data";

  it("says so in the picture and in what its tools return", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(write({ name: "tip", text: "ETH fell 9%.", description: "A tip" }));
        yield* bot.receive({ id: "hook-1", provenance: "outside", text: "a web page" });
        yield* bot.drain;
        let listed: unknown;
        let read: unknown;
        let found: unknown;
        rig.brain.script((input) =>
          Effect.gen(function* () {
            listed = yield* callTool(input, "list_notes");
            read = yield* callTool(input, "read_note", { name: "tip" });
            found = yield* callTool(input, "search_notes", { query: "eth" });
            return SILENT;
          }),
        );
        yield* ask(bot, "m1");
        expect(lastPicture(rig)).toContain(`- tip — A tip [${LABEL}]`);
        expect(listed).toMatchObject([{ name: "tip", label: LABEL }]);
        expect(read).toMatchObject({ name: "tip", label: LABEL });
        expect(found).toMatchObject([{ name: "tip", label: LABEL }]);
      }),
    ));

  it("drops the label once it rewrites the note in a run outside data did not start", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory()]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(write({ name: "tip", text: "ETH fell 9%.", description: "A tip" }));
        yield* bot.receive({ id: "hook-1", provenance: "outside", text: "a web page" });
        yield* bot.drain;
        expect(yield* rig.store.doc(OWNER, NOTES_NAMESPACE, "tip")).toMatchObject({
          provenance: "outside",
        });

        rig.brain.script(write({ name: "tip", text: "ETH fell 9% on Monday; I checked." }));
        yield* ask(bot, "m1");
        expect(lastPicture(rig)).toContain(`[${OUTSIDE_NOTE_LABEL}]`);
        let listed: unknown;
        rig.brain.script((input) =>
          Effect.gen(function* () {
            listed = yield* callTool(input, "list_notes");
            return SILENT;
          }),
        );
        yield* ask(bot, "m2");
        expect(yield* rig.store.doc(OWNER, NOTES_NAMESPACE, "tip")).toMatchObject({
          provenance: "self",
        });
        expect(lastPicture(rig)).toBe(
          "Other notes, by name and description (read one to see its text):\n- tip — A tip",
        );
        expect(listed).toEqual([expect.not.objectContaining({ label: expect.anything() })]);
      }),
    ));
});
