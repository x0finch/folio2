import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import type { Change } from "../src";
import {
  MEMORY_MAX_CHARS,
  MEMORY_PAGE,
  MEMORY_SECTION_TITLE,
  memory,
} from "../src/capabilities/memory";
import { OWNER_EDITS_SECTION_TITLE, ownerEdits } from "../src/capabilities/owner-edits";
import { SECRET_REMOVED } from "../src/capabilities/redact";
import { SKILLS_SECTION_TITLE, skills } from "../src/capabilities/skills";
import { workspace } from "../src/capabilities/workspace";
import { callTool, SILENT, say } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

type Rig = ReturnType<typeof makeRig>;

const ownerFile = (path: string, content: string, updatedAt = 0): Change => ({
  _tag: "FilePut",
  file: { owner: OWNER, path, content, size: content.length, provenance: "owner", updatedAt },
});

const section = (rig: Rig, title: string) =>
  rig.brain.inputs.at(-1)?.picture.find((part) => part.title === title)?.body ?? "";

const ask = (bot: Effect.Success<ReturnType<Rig["boot"]>>, id: string, text = "hi") =>
  Effect.gen(function* () {
    yield* bot.receive({ id, provenance: "owner", text });
    yield* bot.drain;
  });

describe("its memory is one page it edits itself", () => {
  it("has its whole memory page in every request, is asked to tidy near the limit, and cannot pass it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), workspace()]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(section(rig, MEMORY_SECTION_TITLE)).toContain("you remember nothing yet");

        const page = `风险偏好：只拿 BTC 和 ETH\n${"长期持有。".repeat(700)}\n最后一行`;
        yield* rig.store.commit([ownerFile(MEMORY_PAGE, page)]);
        rig.brain.script(say("Ok."));
        yield* ask(bot, "m1");
        expect(section(rig, MEMORY_SECTION_TITLE)).toContain(page);
        expect(section(rig, MEMORY_SECTION_TITLE)).toContain("Tidy it in this run");

        const results: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            results.push(
              yield* callTool(input, "write_file", {
                path: MEMORY_PAGE,
                content: "x".repeat(MEMORY_MAX_CHARS + 1),
              }),
              yield* callTool(input, "write_file", { path: "memory/btc.md", content: "x" }),
            );
            return SILENT;
          }),
        );
        yield* ask(bot, "m2");
        expect(results).toEqual([
          { failed: expect.stringContaining("at most 4000 characters") },
          { failed: expect.stringContaining("edit that instead") },
        ]);
        expect((yield* rig.store.files(OWNER)).map((file) => file.path)).toEqual([MEMORY_PAGE]);
      }),
    ));

  it("lists each skill by its first line, and offers no dedicated memory, goal or skill tools", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), skills(), workspace()]);
        yield* rig.store.commit([
          ownerFile("skills/weekly-review.md", "# Weekly review of net worth and movers\n1. …"),
        ]);
        rig.brain.script(say("Hi."));
        const bot = yield* rig.boot();
        yield* bot.drain;
        expect(section(rig, SKILLS_SECTION_TITLE)).toContain(
          "- weekly-review: Weekly review of net worth and movers",
        );
        const names = rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name) ?? [];
        expect(names).toContain("write_file");
        for (const gone of [
          "remember",
          "forget",
          "search_memories",
          "propose_goals",
          "read_skill",
          "write_skill",
          "delete_skill",
        ])
          expect(names).not.toContain(gone);
      }),
    ));

  it("never keeps a secret in a file: it is removed before the write", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), workspace()]);
        const results: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            results.push(
              yield* callTool(input, "write_file", {
                path: MEMORY_PAGE,
                content: "Binance API key: sk-live-4f9a8b7c6d5e4f3a2b1c0d9e",
              }),
            );
            return SILENT;
          }),
        );
        const bot = yield* rig.boot();
        yield* bot.drain;
        const file = yield* rig.store.file(OWNER, MEMORY_PAGE);
        expect(file?.content).toBe(`Binance API key: ${SECRET_REMOVED}`);
        expect(results).toMatchObject([{ secrets_removed: 1 }]);
      }),
    ));

  it("follows the user's own edit of its memory page on its next run", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([memory(), workspace(), ownerEdits()]);
        rig.brain.script((input) =>
          Effect.as(
            callTool(input, "write_file", { path: MEMORY_PAGE, content: "Holds only BTC." }),
            SILENT,
          ),
        );
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(HOUR);
        yield* rig.store.commit([ownerFile(MEMORY_PAGE, "Holds BTC and ETH.", HOUR)]);
        yield* TestClock.adjust(HOUR);
        const read: Array<unknown> = [];
        rig.brain.script((input) =>
          Effect.gen(function* () {
            read.push(yield* callTool(input, "read_file", { path: MEMORY_PAGE }));
            return SILENT;
          }),
        );
        yield* ask(bot, "m1", "what do I hold long term?");
        expect(section(rig, OWNER_EDITS_SECTION_TITLE)).toContain(
          "- wrote or edited your file memory/MEMORY.md",
        );
        expect(read).toMatchObject([{ content: "Holds BTC and ETH." }]);
      }),
    ));
});
