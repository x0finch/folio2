import type { PGlite } from "@electric-sql/pglite";
import { eq, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterAll } from "vitest";
import { type DbClient, provideDbClient } from "../src/client";
import { connectPostgres, handleOf, type PgConnection, rowsOf } from "../src/connect";
import { provideCurrentUser } from "../src/current-user";
import { Database, DatabaseForOracle, type DbRequest, GlobalDatabase } from "../src/database";
import { migratePostgres } from "../src/migrate";
import { connectPglite } from "../src/pglite";
import { user } from "../src/schema/auth";
import { openMigratedPglite } from "./pglite-image/open";

// Shared harness for these stores' tests, running the production path: ticket layer, then Tag, with connection and user read at op time over a real Postgres; only the clock is fake.
//
// Every test file imports this module afresh, so each gets its own migrated database: an in-process PGlite loaded from the run's migrated image (tests/pglite-image) by default, or a throwaway database on a real server when FOLIO_TEST_POSTGRES_URL is set (the postgres.js path production uses).

const SERVER_URL = process.env.FOLIO_TEST_POSTGRES_URL;

const openOnServer = async (serverUrl: string): Promise<PgConnection> => {
  const name = `folio_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = connectPostgres(serverUrl);
  await handleOf(admin).execute(`create database ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const opened = connectPostgres(url.href);
  await migratePostgres(opened);
  afterAll(async () => {
    await opened.close();
    await handleOf(admin).execute(`drop database ${name}`);
    await admin.close();
  });
  return opened;
};

export interface Statement {
  sql: string;
  params: unknown[];
}

let recording: Statement[] | undefined;

// Forwards everything; `query` also notes what the ops sent, so a test can look at the plan of the production statement instead of a copy of it. Methods are bound to the real instance because PGlite keeps private fields.
const noting = (client: PGlite): PGlite =>
  new Proxy(client, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "query") return value.bind(target);
      return (query: string, params: unknown[] = [], options?: unknown) => {
        recording?.push({ sql: query, params });
        return value.call(target, query, params, options);
      };
    },
  });

const pglite = SERVER_URL ? undefined : await openMigratedPglite();

const openInProcess = (client: PGlite): PgConnection => {
  const opened = connectPglite(noting(client));
  afterAll(() => opened.close());
  return opened;
};

export const connection = pglite ? openInProcess(pglite) : await openOnServer(SERVER_URL ?? "");

/** Plans are read through PGlite's own client; on a real server those tests are skipped. */
export const canReadPlans = pglite !== undefined;

/** The statements (outside transactions) that `run` sent to the database. */
export const statementsOf = async <A>(
  run: () => Promise<A>,
): Promise<{ result: A; statements: Statement[] }> => {
  const statements: Statement[] = [];
  recording = statements;
  try {
    return { result: await run(), statements };
  } finally {
    recording = undefined;
  }
};

export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

/**
 * Every node of the executed plan. Sequential scans are disabled first, so a `Seq Scan` in the result
 * means no index can serve that access at all, whatever the table statistics say.
 */
export const planOf = async (statement: Statement): Promise<PlanNode[]> => {
  if (!pglite) throw new Error("plans need the in-process database");
  await pglite.exec("set enable_seqscan = off");
  try {
    const { rows: explained } = await pglite.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      `explain (analyze, format json) ${statement.sql}`,
      statement.params,
    );
    const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];
    return flatten(explained[0]["QUERY PLAN"][0].Plan);
  } finally {
    await pglite.exec("reset enable_seqscan");
  }
};

/** Rows of `table` the executed plan touched: returned or filtered out, over all loops. */
export const rowsRead = (plan: readonly PlanNode[], table: string): number =>
  plan
    .filter((node) => node["Relation Name"] === table)
    .reduce(
      (sum, node) =>
        sum + (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"],
      0,
    );

/** The drizzle handle, for seeding and for looking at what the ops stored. */
export const db = handleOf(connection);

/** Recreates the user, so every row it owned is gone (cascade) and the next case starts empty. */
export const resetUser = async (userId: string, name = userId): Promise<void> => {
  await db.delete(user).where(eq(user.id, userId));
  await db.insert(user).values({
    id: userId,
    name,
    email: `${userId}@example.com`,
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
};

export const rows = <T>(query: SQL): Promise<T[]> => rowsOf<T>(db, query);

/** Why a statement was rejected: drizzle wraps the driver's error, whose message names the violated constraint. */
export const rejection = (statement: PromiseLike<unknown>): Promise<string> =>
  Promise.resolve(statement).then(
    () => "",
    (error: Error) => (error.cause instanceof Error ? error.cause.message : error.message),
  );

// The clock is fake because TTL / stale logic uses `Clock` and tests assert exact values like now + ttl.
export const NOW = 1000;

// Runs an effect that needs only `DbClient`; not exported: cases get services via `forDomain` / `forGlobal` / `forOracle`.
const runDb = <A>(effect: Effect.Effect<A, never, DbClient>, nowMs = NOW): Promise<A> =>
  Effect.runPromise(
    Effect.andThen(TestClock.setTime(nowMs), effect).pipe(
      provideDbClient(connection),
      Effect.provide(TestClock.layer()),
    ),
  );

// Promise handle for a service, so cases can `await store.create(...)` directly.
type Promisified<S> = {
  [K in keyof S]: S[K] extends (...args: infer A) => Effect.Effect<infer R, infer _E, infer _R>
    ? (...args: A) => Promise<R>
    : S[K];
};

// Handle for one domain: `forDomain((db) => db.tabPins)` then `tabPins(USER_A).create(...)`. One `Database.layer` serves all users; userId is read at op time from `CurrentUser`.
//
// Cases get services only through the aggregate `Database`, not per-domain Tags.
//
// Tests stay Promise-shaped: they check persistence (real SQL, key conflicts, cross-user isolation), not timing.
export const forDomain =
  <S extends object>(pick: (db: Database["Service"]) => S) =>
  (userId: string, nowMs = NOW): Promisified<S> =>
    promisifiedFrom<S, Database, DbRequest>(
      Effect.map(Database, pick),
      (effect) => effect.pipe(Effect.provide(Database.layer), provideCurrentUser(userId)),
      nowMs,
    );

// Handle for `GlobalDatabase`: no userId parameter, and it can't reach `CurrentUser`, which is exactly how it differs from the per-user half.
export const forGlobal =
  <S extends object>(pick: (db: GlobalDatabase["Service"]) => S) =>
  (nowMs = NOW): Promisified<S> =>
    promisifiedFrom<S, GlobalDatabase, DbClient>(
      Effect.map(GlobalDatabase, pick),
      (effect) => Effect.provide(effect, GlobalDatabase.layer),
      nowMs,
    );

// Handle for the oracle ticket; `namer` is a constructor parameter (db has no vendor), and most cases use the default.
export const forOracle =
  <S extends object>(pick: (db: DatabaseForOracle["Service"]) => S) =>
  (userId: string, namer: string, nowMs = NOW): Promisified<S> =>
    promisifiedFrom<S, DatabaseForOracle, DbRequest>(
      Effect.map(DatabaseForOracle, pick),
      (effect) =>
        effect.pipe(Effect.provide(DatabaseForOracle.layer(namer)), provideCurrentUser(userId)),
      nowMs,
    );

// Getting the service is an effect (ticket `T`); who it runs as is a combinator that supplies what the methods need (`U`); `runDb` supplies the remaining `DbClient`.
const promisifiedFrom = <S extends object, T, U>(
  service: Effect.Effect<S, never, T>,
  scope: <A>(effect: Effect.Effect<A, never, T | U>) => Effect.Effect<A, never, DbClient>,
  nowMs = NOW,
): Promisified<S> =>
  new Proxy({} as Promisified<S>, {
    get:
      (_target, key) =>
      (...args: unknown[]) =>
        runDb(
          scope(
            Effect.flatMap(service, (resolved) => {
              const method = (resolved as Record<string | symbol, unknown>)[key];
              if (typeof method !== "function") {
                throw new TypeError(`not a method on the service: ${String(key)}`);
              }
              return (method as (...a: unknown[]) => Effect.Effect<unknown, never, U>).apply(
                resolved,
                args,
              );
            }),
          ),
          nowMs,
        ),
  });
