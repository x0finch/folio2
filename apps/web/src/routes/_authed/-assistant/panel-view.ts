// What the assistant's screens make of its files. Pure, so it is tested in node.

/** The assistant's one memory page; no screen shows this name. */
export const MEMORY_PAGE = "memory/MEMORY.md";
/** Its own notes and methods: not something it made for the reader. */
const OWN_FOLDERS = ["memory/", "skills/"] as const;

/** What it made for the reader: pages, scripts and reports. */
export const otherFiles = <F extends { readonly path: string }>(
  files: ReadonlyArray<F>,
): ReadonlyArray<F> =>
  files.filter((file) => !OWN_FOLDERS.some((folder) => file.path.startsWith(folder)));
