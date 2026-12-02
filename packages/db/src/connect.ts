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

/** Longest one statement may run; the slowest serving query (a ref index chunk) is well under it. */
export const STATEMENT_TIMEOUT_MS = 60_000;
/** A transaction left open this long without a statement is a stuck caller holding locks. */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
/** Idle pooled connections close after this, before proxies and managed servers drop them silently. */
const IDLE_CONNECTION_TIMEOUT_S = 120;
const CONNECT_TIMEOUT_S = 10;
/** How long `close` lets running queries finish before cutting the connections. */
const CLOSE_TIMEOUT_S = 3;

export interface PoolOptions {
  /** Most connections the pool opens. */
  readonly max?: number;
  /** False behind a transaction-mode pooler (PgBouncer, Supavisor), which can't keep prepared statements. */
  readonly prepare?: boolean;
  /** Per-statement limit in ms; 0 lifts it (the migrator: an index build may take longer). */
  readonly statementTimeoutMs?: number /** False sends no session settings at connect: a pooler may refuse start-up parameters it doesn't know. */;
  readonly sessionTimeouts?: boolean;
}

/** PgBouncer's refusal of a start-up parameter outside its `ignore_startup_parameters`. */
export const isStartupParameterRefusal = (error: unknown): boolean =>
  error instanceof Error && /unsupported startup parameter/i.test(error.message);

/** One pool per process: build it once at start-up and share it across requests. Connects lazily. */
export const connectPostgres = (url: string, options: PoolOptions = {}): PgConnection => {
  const client = postgres(url, {
    max: options.max,
    prepare: options.prepare ?? true,
    idle_timeout: IDLE_CONNECTION_TIMEOUT_S,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection:
      options.sessionTimeouts === false
        ? {}
        : {
            statement_timeout: options.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS,
            idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
          },
    // Notices (e.g. "relation already exists, skipping" from the migrator) are not app events.
    onnotice: () => {},
  });
  return makeConnection(drizzle(client), () => client.end({ timeout: CLOSE_TIMEOUT_S }));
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
