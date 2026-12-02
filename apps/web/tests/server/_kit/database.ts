import { connectPglite } from "@folio/db/pglite";
import { openMigratedPglite } from "@folio/db/testing";
import { attachDatabase } from "@/lib/server/platform/database";

// Every test file loads this module afresh (vitest isolates modules per file), so each gets its own
// in-process Postgres with the production migrations (an image migrated once per run), attached
// where the app looks for its database.
const pg = await openMigratedPglite();
attachDatabase(connectPglite(pg));

/** Raw SQL for fixtures and for looking at what was stored; `?` placeholders, in order. */
export const sql = async <Row = Record<string, unknown>>(
  text: string,
  ...params: unknown[]
): Promise<Row[]> => {
  let n = 0;
  const { rows } = await pg.query<Row>(
    text.replace(/\?/g, () => `$${++n}`),
    params,
  );
  return rows;
};
