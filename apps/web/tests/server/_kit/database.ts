import { PGlite } from "@electric-sql/pglite";
import { connectPglite, migratePglite } from "@folio/db/pglite";
import { attachDatabase } from "@/lib/server/platform/database";

// Every test file loads this module afresh (vitest isolates modules per file), so each gets its own
// in-process Postgres with the production migrations, attached where the app looks for its database.
const pg = new PGlite();
const connection = connectPglite(pg);
await migratePglite(connection);
attachDatabase(connection);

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
