// Generates the data-version triggers from the table registry (`src/schema/tables.ts`); tests/data-version-triggers.test.ts diffs the output against the migration and the catalog.
//
// drizzle-kit doesn't know triggers: when a migration adds a triggered table, append the create block to it by hand (functions are `CREATE OR REPLACE`, triggers are dropped first, so the block is re-runnable).
//
// Usage (in packages/db): pnpm db:triggers

import { type DataVersionEvent as Event, TABLES } from "#tables";

const triggered = Object.entries(TABLES).flatMap(([table, c]) =>
  c.kind === "own" || c.kind === "via" ? [{ table, ...c }] : [],
);

const OWN_FUNCTION = "data_version_bump_own";
const viaFunction = (parent: string) => `data_version_bump_via_${parent}`;
const nameOf = (table: string, e: Event) => `${table}_data_version_${e}`;

// The EXISTS guard keeps a user-delete cascade from re-inserting the version row (and failing its FK); the upsert makes concurrent bumps add up.
const BUMP =
  '\tINSERT INTO "user_data_version" ("user_id", "version")\n' +
  '\tSELECT owner, 1 WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = owner)\n' +
  '\tON CONFLICT ("user_id") DO UPDATE SET "version" = "user_data_version"."version" + 1;\n' +
  "\tRETURN NULL;\nEND;\n$$;";

const functionHead = (name: string) =>
  `CREATE OR REPLACE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$\nDECLARE\n\towner text;\nBEGIN\n`;

const ownFunction = (): string =>
  functionHead(OWN_FUNCTION) +
  '\tIF TG_OP = \'DELETE\' THEN owner := OLD."user_id"; ELSE owner := NEW."user_id"; END IF;\n' +
  BUMP;

// One function per parent: a static lookup, not dynamic SQL built from trigger arguments.
const viaFunctionSql = (parent: string, fk: string): string =>
  functionHead(viaFunction(parent)) +
  `\tIF TG_OP = 'DELETE' THEN\n\t\tSELECT p."user_id" INTO owner FROM "${parent}" p WHERE p."id" = OLD."${fk}";\n` +
  `\tELSE\n\t\tSELECT p."user_id" INTO owner FROM "${parent}" p WHERE p."id" = NEW."${fk}";\n\tEND IF;\n` +
  BUMP;

const trigger = (table: string, e: Event, fn: string): string =>
  `CREATE TRIGGER "${nameOf(table, e)}" AFTER ${e.toUpperCase()} ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${fn}"();`;

const updateWhenChanged = (table: string, columns: readonly string[]): string =>
  `CREATE TRIGGER "${nameOf(table, "update")}" AFTER UPDATE OF ${columns.map((c) => `"${c}"`).join(", ")} ON "${table}" FOR EACH ROW\n` +
  `\tWHEN (${columns.map((c) => `OLD."${c}" IS DISTINCT FROM NEW."${c}"`).join(" OR ")})\n` +
  `\tEXECUTE FUNCTION "${OWN_FUNCTION}"();`;

export interface DataVersionTrigger {
  name: string;
  table: string;
  sql: string;
}

export function dataVersionFunctions(): string[] {
  const parents = new Map(triggered.flatMap((t) => (t.kind === "via" ? [[t.parent, t.fk]] : [])));
  return [ownFunction(), ...[...parents].map(([parent, fk]) => viaFunctionSql(parent, fk))];
}

export function dataVersionTriggers(): DataVersionTrigger[] {
  return triggered.flatMap((t) =>
    t.events.map((e) => ({
      name: nameOf(t.table, e),
      table: t.table,
      sql:
        t.kind === "via"
          ? trigger(t.table, e, viaFunction(t.parent))
          : t.whenChanged
            ? updateWhenChanged(t.table, t.whenChanged)
            : trigger(t.table, e, OWN_FUNCTION),
    })),
  );
}

/** Functions first, then each trigger dropped and recreated: the whole block can be pasted into any later migration. */
export function createDataVersionTriggers(): string[] {
  return [
    ...dataVersionFunctions(),
    ...dataVersionTriggers().flatMap((t) => [
      `DROP TRIGGER IF EXISTS "${t.name}" ON "${t.table}";`,
      t.sql,
    ]),
  ];
}

export const STATEMENT_BREAK = "\n--> statement-breakpoint\n";

if ((import.meta as { main?: boolean }).main) {
  console.log("-- Append to the end of the migration (after its last statement):");
  console.log(STATEMENT_BREAK + createDataVersionTriggers().join(STATEMENT_BREAK));
}
