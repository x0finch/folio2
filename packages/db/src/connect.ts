import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { type SQL, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { account, passkey, session, user, verification } from "./schema/auth";

/** Driver-neutral handle: postgres.js against a server, PGlite in-process, and a transaction of either. Package-private. */
export type Drizzle = PgDatabase<PgQueryResultHKT>;

/** An open database. Opaque on purpose: the drizzle handle never leaves the package. */
export interface PgConnection {
  /** Ends the pool; call it when the process (or test file) is done. */
  readonly close: () => Promise<void>;
}

const handles = new WeakMap<PgConnection, Drizzle>();

export const makeConnection = (db: Drizzle, close: () => Promise<void>): PgConnection => {
  const connection: PgConnection = { close };
  handles.set(connection, db);
  return connection;
};

export const handleOf = (connection: PgConnection): Drizzle => {
  const db = handles.get(connection);
  if (!db) throw new Error("db: not a connection opened by @folio/db");
  return db;
};

export interface PoolOptions {
  /** Most connections the pool opens. */
  readonly max?: number;
}

/** One pool per process: build it once at start-up and share it across requests. Connects lazily. */
export const connectPostgres = (url: string, options: PoolOptions = {}): PgConnection => {
  // Notices (e.g. "relation already exists, skipping" from the migrator) are not app events.
  const client = postgres(url, { max: options.max, onnotice: () => {} });
  return makeConnection(drizzle(client), () => client.end());
};

/** One round trip, for health checks; rejects when the database is unreachable. */
export const ping = async (connection: PgConnection): Promise<void> => {
  await handleOf(connection).execute(sql`select 1`);
};

// postgres.js resolves `execute` to the row array itself; PGlite wraps it in `{ rows }`.
export const rowsOf = async <T>(db: Drizzle, query: SQL): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
};

// better-auth's Drizzle adapter is the one exception: built here from the private handle and the identity tables, without exposing either.
export function createAuthAdapter(connection: PgConnection) {
  return drizzleAdapter(handleOf(connection), {
    provider: "pg",
    schema: { user, session, account, verification, passkey },
  });
}
