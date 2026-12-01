// Single source of the data-version triggers; tests/pg/data-version-triggers.test.ts diffs it against the migration and the catalog.
//
// drizzle-kit doesn't know triggers: when a migration adds an owner table, append the create block to it by hand (functions are `CREATE OR REPLACE`, triggers are dropped first, so the block is re-runnable).
//
// Usage (in packages/db): pnpm pg:triggers

type Event = "insert" | "update" | "delete";

// Table has its own user_id.
const OWN: ReadonlyArray<readonly [table: string, events: readonly Event[]]> = [
  ["accounts", ["insert", "update", "delete"]],
  ["portfolios", ["insert", "update", "delete"]],
  ["tags", ["insert", "update", "delete"]],
  ["tab_pins", ["insert", "update", "delete"]],
  ["user_settings", ["insert", "update", "delete"]],
];

// Table hangs off a user_id parent via FK: the trigger looks up ownership in the parent.
const VIA: ReadonlyArray<
  readonly [table: string, events: readonly Event[], parent: string, fk: string]
> = [
  // The only snapshot UPDATE is pruneNotes on old snapshots, which are off-screen.
  ["snapshots", ["insert", "delete"], "accounts", "account_id"],
  ["account_tags", ["insert", "update", "delete"], "accounts", "account_id"],
  ["manual_activity", ["insert", "update", "delete"], "accounts", "account_id"],
  ["portfolio_accounts", ["insert", "update", "delete"], "portfolios", "portfolio_id"],
];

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

// Bump only when one of the three user-editable columns really changed (price / info refreshes don't).
const TOKENS_TRIGGER =
  'CREATE TRIGGER "tokens_data_version_update" AFTER UPDATE OF "symbol", "name", "self_price" ON "tokens" FOR EACH ROW\n' +
  '\tWHEN (OLD."symbol" IS DISTINCT FROM NEW."symbol" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."self_price" IS DISTINCT FROM NEW."self_price")\n' +
  `\tEXECUTE FUNCTION "${OWN_FUNCTION}"();`;

export interface DataVersionTrigger {
  name: string;
  table: string;
  sql: string;
}

export function dataVersionFunctions(): string[] {
  const parents = new Map(VIA.map(([, , parent, fk]) => [parent, fk]));
  return [ownFunction(), ...[...parents].map(([parent, fk]) => viaFunctionSql(parent, fk))];
}

export function dataVersionTriggers(): DataVersionTrigger[] {
  const own = OWN.flatMap(([table, events]) =>
    events.map((e) => ({ name: nameOf(table, e), table, sql: trigger(table, e, OWN_FUNCTION) })),
  );
  const via = VIA.flatMap(([table, events, parent]) =>
    events.map((e) => ({
      name: nameOf(table, e),
      table,
      sql: trigger(table, e, viaFunction(parent)),
    })),
  );
  return [
    ...own,
    ...via,
    { name: "tokens_data_version_update", table: "tokens", sql: TOKENS_TRIGGER },
  ];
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
