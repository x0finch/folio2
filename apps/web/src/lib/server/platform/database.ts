import { connectPostgres, type PgConnection } from "@folio/db";
import { config, isPgliteUrl } from "./config";

/** Connections the pool may open when `DATABASE_POOL_MAX` is unset: requests plus the one job worker, well under Postgres' default of 100. */
const DEFAULT_POOL_MAX = 10;

const PGLITE_PREFIX = "pglite://";
const PGLITE_IN_MEMORY = "memory";

let current: PgConnection | undefined;

/** The process's one database; open for as long as the process serves. */
export const databaseConnection = (): PgConnection => {
  if (!current) throw new Error("database: not open yet");
  return current;
};

/** Adopts an already open, migrated connection; tests hand in their own PGlite this way. */
export const attachDatabase = (connection: PgConnection): void => {
  current = connection;
};

// PGlite is a development dependency: imported only on this path, so a production install runs without it.
const openPglite = async (url: string, migrationsFolder?: string): Promise<PgConnection> => {
  if (config("NODE_ENV") === "production") {
    throw new Error("database: pglite:// is refused when NODE_ENV=production");
  }
  const [{ PGlite }, { connectPglite, migratePglite }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("@folio/db/pglite"),
  ]);
  const dataDir = url.slice(PGLITE_PREFIX.length);
  const connection = connectPglite(
    dataDir === PGLITE_IN_MEMORY ? new PGlite() : new PGlite(dataDir),
  );
  await migratePglite(connection, migrationsFolder);
  return connection;
};

const openPostgres = async (url: string, migrationsFolder?: string): Promise<PgConnection> => {
  const connection = connectPostgres(url, {
    max: config("DATABASE_POOL_MAX") ?? DEFAULT_POOL_MAX,
  });
  const { migratePostgres } = await import("@folio/db/migrate");
  await migratePostgres(connection, migrationsFolder);
  return connection;
};

/** Connects to `DATABASE_URL` and applies pending migrations; resolves once the database is ready to serve. */
export const openDatabase = async (migrationsFolder?: string): Promise<void> => {
  const url = config("DATABASE_URL");
  attachDatabase(
    await (isPgliteUrl(url)
      ? openPglite(url, migrationsFolder)
      : openPostgres(url, migrationsFolder)),
  );
};

export const closeDatabase = async (): Promise<void> => {
  const connection = current;
  current = undefined;
  await connection?.close();
};
