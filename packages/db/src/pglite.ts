import type { PGlite } from "@electric-sql/pglite";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { handleOf, makeConnection, type PgConnection } from "./connect";
import { MIGRATIONS_FOLDER } from "./migrations-folder";

// In-process Postgres (`@folio/db/pglite`) for tests and local development: the same ops and migrations as production, on PGlite instead of a server.

/** `close` shuts the PGlite instance down. */
export const connectPglite = (client: PGlite): PgConnection =>
  makeConnection(drizzle(client), () => client.close());

/** Same contract as `migratePostgres`, for connections from `connectPglite`. */
export const migratePglite = (
  connection: PgConnection,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> => migrate(handleOf(connection) as PgliteDatabase, { migrationsFolder });
