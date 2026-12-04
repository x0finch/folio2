import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { type Bot, BrainError, type BrainInput } from "../src";
import {
  APPEND_FILE,
  DELETE_FILE,
  FILES_SECTION_TITLE,
  LIST_FILES,
  READ_FILE,
  SEARCH_FILES,
  WRITE_FILE,
  workspace,
} from "../src/capabilities/workspace";
import { callTool, SILENT } from "../src/testing";
import { makeRig, OWNER, run } from "./rig";

const steps =
  (results: Array<unknown>, ...calls: ReadonlyArray<readonly [string, unknown]>) =>
  (input: BrainInput) =>
    Effect.as(
      Effect.forEach(calls, ([name, args]) =>
        Effect.map(callTool(input, name, args), (result) => {
          results.push(result);
        }),
      ),
      SILENT,
    );

const ask = (bot: Bot, id: string, extra: { private?: boolean } = {}) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text: "hi", ...extra }), bot.drain);

const ready = (config: Parameters<typeof workspace>[0] = {}) =>
  Effect.gen(function* () {
    const rig = makeRig([workspace(config)]);
    const bot = yield* rig.boot();
    yield* bot.drain;
    return { rig, bot };
  });

describe("its own files", () => {
  it("writes, appends, reads in line ranges, lists, searches and deletes its files", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* ready({ maxReadChars: 12 });
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [WRITE_FILE, { path: "notes/log.md", content: "one\ntwo\n" }],
            [APPEND_FILE, { path: "notes/log.md", content: "three\nfour" }],
            [READ_FILE, { path: "notes/log.md" }],
            [READ_FILE, { path: "notes/log.md", from_line: 3, lines: 1 }],
            [WRITE_FILE, { path: "pages/a.html", content: "Bitcoin ETF flows" }],
            [SEARCH_FILES, { query: "THREE" }],
            [LIST_FILES, { prefix: "notes/" }],
            [DELETE_FILE, { path: "pages/a.html" }],
            [READ_FILE, { path: "pages/a.html" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results[0]).toEqual({ path: "notes/log.md", size: 8, created: true });
        expect(results[1]).toEqual({ path: "notes/log.md", size: 18, created: false });
        // 18 characters are over the 12 a read may return: it stops at whole lines and says where to go on.
        expect(results[2]).toMatchObject({
          lines_total: 4,
          from_line: 1,
          to_line: 2,
          content: "one\ntwo",
          note: expect.stringContaining("from_line 3"),
        });
        expect(results[3]).toMatchObject({ from_line: 3, to_line: 3, content: "three" });
        expect(results[5]).toEqual({ matches: [{ path: "notes/log.md", line: 3, text: "three" }] });
        expect(results[6]).toMatchObject({
          files: [{ path: "notes/log.md", size: 18 }],
          count: 2,
          total_size: 35,
        });
        expect(results[7]).toEqual({ deleted: "pages/a.html" });
        expect(results[8]).toEqual({ failed: expect.stringContaining('no file "pages/a.html"') });
        expect(yield* rig.store.files(OWNER)).toMatchObject([{ path: "notes/log.md", size: 18 }]);
        expect((yield* rig.store.file(OWNER, "notes/log.md"))?.content).toBe(
          "one\ntwo\nthree\nfour",
        );

        rig.brain.script(() => Effect.succeed(SILENT));
        yield* ask(bot, "m2");
        expect(
          rig.brain.inputs.at(-1)?.picture.find((s) => s.title === FILES_SECTION_TITLE)?.body,
        ).toContain("- notes/log.md (18 B,");
      }),
    ));

  it("names files in any language, and still refuses separators, dot-segments and control characters", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* ready({});
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [WRITE_FILE, { path: "skills/周报-v2.md", content: "每周一" }],
            [READ_FILE, { path: "skills/周报-v2.md" }],
            [WRITE_FILE, { path: "notes/हिन्दी_नोट.txt", content: "x" }],
            [WRITE_FILE, { path: "skills/../周报.md", content: "x" }],
            [WRITE_FILE, { path: "skills/.周报", content: "x" }],
            [WRITE_FILE, { path: "skills/周\\报.md", content: "x" }],
            [WRITE_FILE, { path: "skills/周\u0007报.md", content: "x" }],
            [WRITE_FILE, { path: "skills/周\n报.md", content: "x" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results.slice(0, 3)).toMatchObject([
          { path: "skills/周报-v2.md", created: true },
          { content: "每周一" },
          { created: true },
        ]);
        for (const refused of results.slice(3))
          expect(refused).toEqual({ failed: expect.stringContaining("is not a file path") });
        expect((yield* rig.store.files(OWNER)).map((file) => file.path).toSorted()).toEqual([
          "notes/हिन्दी_नोट.txt",
          "skills/周报-v2.md",
        ]);
      }),
    ));

  it("refuses a bad path, binary content and every limit, writing nothing", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* ready({ maxFiles: 2, maxTotalBytes: 20, maxFileBytes: 12 });
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [WRITE_FILE, { path: "../etc/passwd", content: "x" }],
            [WRITE_FILE, { path: "/abs.txt", content: "x" }],
            [WRITE_FILE, { path: "a/.hidden", content: "x" }],
            [WRITE_FILE, { path: "bin.dat", content: "a\u0000b" }],
            [WRITE_FILE, { path: "big.txt", content: "x".repeat(13) }],
            [WRITE_FILE, { path: "a.txt", content: "x".repeat(10) }],
            [WRITE_FILE, { path: "b.txt", content: "y".repeat(11) }],
            [WRITE_FILE, { path: "b.txt", content: "y".repeat(10) }],
            [WRITE_FILE, { path: "c.txt", content: "z" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results.slice(0, 3)).toEqual([
          { failed: expect.stringContaining("is not a file path") },
          { failed: expect.stringContaining("is not a file path") },
          { failed: expect.stringContaining("is not a file path") },
        ]);
        expect(results[3]).toEqual({ failed: expect.stringContaining("NUL byte") });
        expect(results[4]).toEqual({ failed: expect.stringContaining("over the 12 B a file") });
        expect(results[5]).toMatchObject({ created: true });
        expect(results[6]).toEqual({ failed: expect.stringContaining("21 B, over the 20 B") });
        expect(results[7]).toMatchObject({ created: true });
        expect(results[8]).toEqual({ failed: expect.stringContaining("2 files, the limit") });
        expect((yield* rig.store.files(OWNER)).map((file) => file.path)).toEqual([
          "a.txt",
          "b.txt",
        ]);
      }),
    ));

  it("keeps nothing a failed run wrote, and a private run only reads", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* ready();
        rig.brain.script((input) =>
          Effect.andThen(
            callTool(input, WRITE_FILE, { path: "draft.txt", content: "half" }),
            Effect.fail(new BrainError({ failure: "fatal", detail: "the model broke" })),
          ),
        );
        yield* ask(bot, "m1");
        expect(yield* rig.store.files(OWNER)).toEqual([]);

        const results: Array<unknown> = [];
        rig.brain.script(steps(results, [WRITE_FILE, { path: "kept.txt", content: "k" }]));
        yield* ask(bot, "m2");
        rig.brain.script(
          steps(
            results,
            [READ_FILE, { path: "kept.txt" }],
            [WRITE_FILE, { path: "secret.txt", content: "s" }],
            [DELETE_FILE, { path: "kept.txt" }],
          ),
        );
        yield* ask(bot, "m3", { private: true });
        expect(results.slice(1)).toEqual([
          expect.objectContaining({ content: "k" }),
          { missing: WRITE_FILE },
          { missing: DELETE_FILE },
        ]);
        expect((yield* rig.store.files(OWNER)).map((file) => file.path)).toEqual(["kept.txt"]);
      }),
    ));

  it("condenses a read on the chore model when there is one, counting its tokens in the run", () =>
    run(
      Effect.gen(function* () {
        const { rig, bot } = yield* ready();
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(results, [WRITE_FILE, { path: "page.txt", content: "Long page. ETF inflow 12." }]),
        );
        yield* ask(bot, "m1");

        rig.brain.script(steps(results, [READ_FILE, { path: "page.txt", focus: "ETF flows" }]));
        yield* ask(bot, "m2");
        expect(results[1]).toMatchObject({ content: "Long page. ETF inflow 12." });

        rig.brain.choreWith((input) => ({
          text: `kept: ${input.text.slice(-14)}`,
          usage: { inputTokens: 300, outputTokens: 20 },
          model: "anthropic:claude-small",
        }));
        rig.brain.script(steps(results, [READ_FILE, { path: "page.txt", focus: "ETF flows" }]));
        yield* ask(bot, "m3");
        expect(results[2]).toMatchObject({
          condensed: "kept: ETF inflow 12.",
          condensed_by: "anthropic:claude-small",
        });
        expect(results[2]).not.toHaveProperty("content");
        expect(rig.brain.chores.at(-1)?.instruction).toContain("ETF flows");
        expect((yield* rig.store.runs(OWNER, 1))[0]?.usage).toEqual({
          inputTokens: 300,
          outputTokens: 20,
        });
      }),
    ));
});
