import { connectPostgres, isStartupParameterRefusal, type PgConnection } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { config, isPgliteUrl, PGLITE_PREFIX, pgliteRefusal } from "./config";

/** Connections the pool may open when `DATABASE_POOL_MAX` is unset: requests plus the one job worker, well under Postgres' default of 100. */
const DEFAULT_POOL_MAX = 10;

const PGLITE_IN_MEMORY = "memory";

const log = getLogger(["folio", "database"]);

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
  const refusal = pgliteRefusal(url, config("NODE_ENV"));
  if (refusal) throw new Error(`database: ${refusal}`);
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

// Migrations get their own short-lived connection without the statement timeout: an index build on
// a large table may legitimately outlast it.
const migrateThenPool = async (
  url: string,
  migrationsFolder: string | undefined,
  sessionTimeouts: boolean,
): Promise<PgConnection> => {
  const prepare = config("DATABASE_PREPARE") !== "false";
  const migrator = connectPostgres(url, {
    max: 1,
    prepare,
    statementTimeoutMs: 0,
    sessionTimeouts,
  });
  try {
    const { migratePostgres } = await import("@folio/db/migrate");
    await migratePostgres(migrator, migrationsFolder);
  } finally {
    await migrator.close();
  }
  return connectPostgres(url, {
    max: config("DATABASE_POOL_MAX") ?? DEFAULT_POOL_MAX,
    prepare,
    sessionTimeouts,
  });
};

// A pooler that refuses the timeout parameters must not keep the app from starting: serve without
// them and say so.
const openPostgres = async (url: string, migrationsFolder?: string): Promise<PgConnection> => {
  try {
    return await migrateThenPool(url, migrationsFolder, true);
  } catch (error) {
    if (!isStartupParameterRefusal(error)) throw error;
    log.warn(
      "the database refused the session timeouts; serving without statement_timeout and idle_in_transaction_session_timeout",
    );
    return migrateThenPool(url, migrationsFolder, false);
  }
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
