// What the panel's tabs make of the assistant's files. Pure, so it is tested in node.

/** The assistant's one memory page; the panel never shows this name. */
export const MEMORY_PAGE = "memory/MEMORY.md";
const SKILLS_FOLDER = "skills/";
const PANEL_FOLDERS = ["memory/", SKILLS_FOLDER] as const;
const MAX_SKILL_NAME_CHARS = 60;
/** The bot's skill list reads the first line, so the title stays one plain line. */
const TITLE_MARKS = /^[#>*\s-]+/;

/** The skill files, by name. */
export const skillFiles = <F extends { readonly path: string }>(
  files: ReadonlyArray<F>,
): ReadonlyArray<F> =>
  files
    .filter((file) => file.path.startsWith(SKILLS_FOLDER))
    .toSorted((a, b) => a.path.localeCompare(b.path));

/** Files outside the panel's folders: pages, scripts and reports, shown under Data. */
export const otherFiles = <F extends { readonly path: string }>(
  files: ReadonlyArray<F>,
): ReadonlyArray<F> =>
  files.filter((file) => !PANEL_FOLDERS.some((folder) => file.path.startsWith(folder)));

/** A skill's text as a title (its first non-empty line) and a body (the rest). */
export const skillParts = (content: string): { title: string; body: string } => {
  const lines = content.split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1) return { title: "", body: "" };
  return {
    title: (lines[first] ?? "").replace(TITLE_MARKS, "").trim(),
    body: lines
      .slice(first + 1)
      .join("\n")
      .trim(),
  };
};

export const skillText = (title: string, body: string): string =>
  body.trim() === "" ? `${title.trim()}\n` : `${title.trim()}\n\n${body.trim()}\n`;

/**
 * Where a new skill titled `title` is kept: its letters and digits in any language joined by "-",
 * numbered when the name is taken. Undefined when the title has none.
 */
export const newSkillPath = (
  title: string,
  taken: ReadonlyArray<{ readonly path: string }>,
): string | undefined => {
  const name = title
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, "-")
    .replace(/^[-_\p{M}]+|-+$/gu, "")
    .slice(0, MAX_SKILL_NAME_CHARS)
    .replace(/-+$/, "");
  if (name === "") return undefined;
  const used = new Set(taken.map((file) => file.path));
  for (let n = 1; ; n++) {
    const path = `${SKILLS_FOLDER}${n === 1 ? name : `${name}-${n}`}.md`;
    if (!used.has(path)) return path;
  }
};
