import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { handleOf, type PgConnection } from "./connect";
import { MIGRATIONS_FOLDER } from "./migrations-folder";

// Its own entry (`@folio/db/pg/migrate`): drizzle's migrator reads the SQL files with `node:fs`, which the request path must not pull in.

/**
 * Applies pending migrations in one transaction; a no-op when the database is current. Call it once at start-up, before serving.
 * Only for connections from `connectPostgres` (the handle is typed driver-neutral, the migrator is not).
 */
export const migratePostgres = (connection: PgConnection): Promise<void> =>
  migrate(handleOf(connection) as PostgresJsDatabase, { migrationsFolder: MIGRATIONS_FOLDER });
