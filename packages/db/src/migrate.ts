import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { handleOf, type PgConnection } from "./connect";
import { MIGRATIONS_FOLDER } from "./migrations-folder";

// Its own entry (`@folio/db/migrate`): drizzle's migrator reads the SQL files with `node:fs`, which only start-up needs.

/**
 * Applies pending migrations in one transaction; a no-op when the database is current. Call it once at start-up, before serving.
 * Only for connections from `connectPostgres` (the handle is typed driver-neutral, the migrator is not).
 * `migrationsFolder`: a bundled build no longer sits next to this package's `drizzle/`, so it says where its copy is.
 */
export const migratePostgres = (
  connection: PgConnection,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> => migrate(handleOf(connection) as PostgresJsDatabase, { migrationsFolder });
