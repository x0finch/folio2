import { Effect } from "effect";
import type { Capability } from "../capability";
import type { Section } from "../types";

export const SKILLS_DIR = "skills/";
export const SKILLS_SECTION_TITLE = "Your skills";
/** Room the list of skills takes in every picture; past it, the rest are named by count. */
export const SKILLS_LIST_MAX_CHARS = 3_000;
const DESCRIPTION_MAX_CHARS = 200;

/** The file a skill named `name` lives in. */
export const skillPath = (name: string): string => `${SKILLS_DIR}${name}.md`;

/** The skill a path holds, when it is a skill file. */
export const skillNameOf = (path: string): string | undefined =>
  path.startsWith(SKILLS_DIR) && path.endsWith(".md")
    ? path.slice(SKILLS_DIR.length, -".md".length)
    : undefined;

/** A skill's description: its first non-empty line, without markdown marks. */
export const skillDescription = (content: string): string =>
  (content.split("\n").find((line) => line.trim() !== "") ?? "")
    .replace(/^[#>*\s-]+/, "")
    .replace(/^description:\s*/i, "")
    .trim()
    .slice(0, DESCRIPTION_MAX_CHARS);

const HOW =
  'A skill is a file skills/<name>.md that says how to do a job that recurs. Its first line says in one sentence when to use it; the rest are the steps: what to look at, with which tools, and exactly what the result must look like. Before doing a job a skill below covers, read its file with read_file and follow it. Write one (write_file) when the user asks for a job they will want again, and rewrite it when they correct how it is done, so every later run does it their way. A repeating wake_me names a skill by its name ("weekly-review" for skills/weekly-review.md).';

/** The skills the bot keeps: names and descriptions in every picture, bodies read on demand. */
export const skills = (): Capability => ({
  name: "skills",
  recall: (ctx) =>
    Effect.gen(function* () {
      const named = (yield* ctx.files()).flatMap((info) => {
        const name = skillNameOf(info.path);
        return name === undefined ? [] : [{ name, path: info.path }];
      });
      const lines: Array<string> = [];
      let room = SKILLS_LIST_MAX_CHARS;
      for (const [index, { name, path }] of named.entries()) {
        const line = `- ${name}: ${skillDescription((yield* ctx.file(path))?.content ?? "")}`;
        if (line.length > room) {
          lines.push(
            `${named.length - index} more; list_files with prefix "${SKILLS_DIR}" shows them.`,
          );
          break;
        }
        room -= line.length;
        lines.push(line);
      }
      return [
        {
          title: SKILLS_SECTION_TITLE,
          body: [HOW, lines.length === 0 ? "None yet." : lines.join("\n")].join("\n\n"),
        },
      ] satisfies ReadonlyArray<Section>;
    }),
});
