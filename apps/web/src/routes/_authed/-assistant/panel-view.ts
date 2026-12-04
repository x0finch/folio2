// Which of the assistant's files each tab of its panel shows. Pure, so it is tested in node.

const PANEL_FOLDERS = ["memory/", "skills/"] as const;
export type PanelFolder = (typeof PANEL_FOLDERS)[number];

/** The index the assistant always reads comes first; the rest by name. */
const MEMORY_INDEX = "memory/MEMORY.md";

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const MAX_NAME_CHARS = 100;

/** The files directly in a folder of the panel, its index first. */
export const folderFiles = <F extends { readonly path: string }>(
  files: ReadonlyArray<F>,
  folder: PanelFolder,
): ReadonlyArray<F> =>
  files
    .filter((file) => file.path.startsWith(folder))
    .toSorted(
      (a, b) =>
        Number(b.path === MEMORY_INDEX) - Number(a.path === MEMORY_INDEX) ||
        a.path.localeCompare(b.path),
    );

/** Files outside the panel's folders: pages, scripts and reports, shown under Data. */
export const otherFiles = <F extends { readonly path: string }>(
  files: ReadonlyArray<F>,
): ReadonlyArray<F> =>
  files.filter((file) => !PANEL_FOLDERS.some((folder) => file.path.startsWith(folder)));

/** Why a new file's name cannot be used, as the server's path rule has it; undefined when it can. */
export const fileNameProblem = (name: string): "name" | undefined =>
  name.length <= MAX_NAME_CHARS && SEGMENT.test(name) ? undefined : "name";
