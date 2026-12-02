import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import * as surface from "../src";
import { provideDbClient } from "../src/client";
import { handleOf, type PgConnection, rowsOf } from "../src/connect";
import { provideCurrentUser } from "../src/current-user";
import { Database, DatabaseForOracle, GlobalDatabase } from "../src/database";
import { connectPglite, migratePglite } from "../src/pglite";
import { TABLES } from "../src/schema/tables";
import { connection, rows } from "./harness";

// Also the migrations and the package surface, which need no data of their own.
//
// Tickets are built once per process and hold no connection; the assembly point calls `provideDbClient(connection)` once per run and each op reads it from context.
//
// So the mechanism is simply one value in context that every reader sees. Two databases make it observable: whatever a run writes or reads must land in the one provided for that run, across all three tickets, and never in the other.

const other = connectPglite(new PGlite());
await migratePglite(other);
afterAll(() => other.close());

const USER = "user-probe";

const seedUser = (target: PgConnection) =>
  handleOf(target).execute(
    sql`insert into "user" (id, name, email, created_at, updated_at) values (${USER}, 'probe', 'probe@example.com', now(), now()) on conflict do nothing`,
  );

const count = async (target: PgConnection, table: string): Promise<number> =>
  (
    await rowsOf<{ n: number }>(
      handleOf(target),
      sql.raw(`select count(*)::int as n from ${table}`),
    )
  )[0].n;

// Production-shaped: three tickets built once (a process-level runtime in production); each run supplies only two values.
const tickets = Layer.mergeAll(
  Database.layer,
  DatabaseForOracle.layer("coingecko"),
  GlobalDatabase.layer,
);

// One "request": a write or read in each of four domains across the three tickets.
const oneRequest = Effect.gen(function* () {
  const db = yield* Database;
  const forOracle = yield* DatabaseForOracle;
  const global = yield* GlobalDatabase;
  yield* db.accounts.create({ connectorId: "manual", label: "probe", creds: null });
  yield* db.settings.update({ hideBalances: true });
  yield* forOracle.cache.put("probe", 1, 60_000);
  return yield* global.accounts.listUserIds();
});

describe("one DbClient per run", () => {
  it("all ops in one run, across tickets and domains, use the connection provided for it", async () => {
    await seedUser(connection);
    await seedUser(other);
    const runtime = ManagedRuntime.make(tickets);

    const seen = await runtime.runPromise(
      oneRequest.pipe(provideCurrentUser(USER), provideDbClient(other)),
    );

    expect(seen).toEqual([USER]);
    for (const table of ["accounts", "user_settings", "user_cache"]) {
      expect([table, await count(other, table)]).toEqual([table, 1]);
      expect([table, await count(connection, table)]).toEqual([table, 0]);
    }
    await runtime.dispose();
  });

  // Negative control for the above (the tickets didn't capture the first connection they saw), and the tickets themselves are shared between runs.
  it("the same tickets, run again with another connection, write there", async () => {
    await seedUser(connection);
    const runtime = ManagedRuntime.make(tickets);
    const request = oneRequest.pipe(Effect.andThen(Database), provideCurrentUser(USER));

    const before = await count(other, "accounts");
    const first = await runtime.runPromise(request.pipe(provideDbClient(other)));
    const second = await runtime.runPromise(request.pipe(provideDbClient(connection)));

    expect(await count(other, "accounts")).toBe(before + 1);
    expect(await count(connection, "accounts")).toBe(1);
    expect(first).toBe(second);
    await runtime.dispose();
  });
});

describe("migrations", () => {
  it("an empty database gets every table of the schema, and nothing else", async () => {
    const live = await rows<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    );
    expect(live.map((r) => r.table_name).sort()).toEqual(Object.keys(TABLES).sort());
  });

  // Start-up runs the migrator every time.
  it("applying again is a no-op: nothing is re-run, nothing is recorded twice", async () => {
    const applied = () =>
      rowsOf<{ n: number }>(
        handleOf(other),
        sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
      );
    const first = await applied();
    await handleOf(other).execute(
      sql`insert into "user" (id, name, email, created_at, updated_at) values ('u', 'u', 'u@example.com', now(), now())`,
    );
    await migratePglite(other);
    await migratePglite(other);
    expect(await applied()).toEqual(first);
    expect(first[0]?.n).toBeGreaterThan(0);
    // Data written between runs survives: the second run didn't recreate anything.
    expect(await rowsOf(handleOf(other), sql`select id from "user" where id = 'u'`)).toEqual([
      { id: "u" },
    ]);
  });

  it("epoch-millisecond columns hold values beyond int4, booleans are booleans", async () => {
    const types = await rows<{ column_name: string; data_type: string }>(
      sql`select column_name, data_type from information_schema.columns
          where table_schema = 'public' and (table_name, column_name) in
            (('snapshots', 'taken_at'), ('snapshots', 'total_usd'), ('portfolios', 'is_default'), ('user', 'created_at'), ('user_cache', 'v'))
          order by column_name`,
    );
    expect(types).toEqual([
      { column_name: "created_at", data_type: "timestamp with time zone" },
      { column_name: "is_default", data_type: "boolean" },
      { column_name: "taken_at", data_type: "bigint" },
      { column_name: "total_usd", data_type: "double precision" },
      { column_name: "v", data_type: "text" },
    ]);
  });
});

describe("@folio/db encapsulation", () => {
  it("a connection can be closed and nothing else: no handle, no client on it", () => {
    expect(Object.keys(connection)).toEqual(["close"]);
  });

  it("connectPostgres connects lazily: opening and closing reach no server", async () => {
    const lazy = surface.connectPostgres("postgres://nobody@127.0.0.1:1/nowhere");
    expect(Object.keys(lazy)).toEqual(["close"]);
    await expect(lazy.close()).resolves.toBeUndefined();
  });

  it("only connections opened by the package are accepted: a look-alike is a defect, not a query", async () => {
    const lookAlike = { close: async () => {} };
    const run = Effect.runPromise(
      Effect.flatMap(surface.GlobalDatabase, (g) => g.accounts.listUserIds()).pipe(
        Effect.provide(surface.GlobalDatabase.layer),
        surface.provideDbClient(lookAlike),
      ),
    );
    await expect(run).rejects.toThrow("not a connection opened by @folio/db");
  });

  // No drizzle handle, schema, raw table, per-domain Tag, query function or `DbClient` / `CurrentUser` Tag leaves the package: domains are reached only through the three tickets, and a user only through the combinator the assembly point uses.
  it("exports the tickets, the combinators, connection helpers and typed errors, nothing else", () => {
    expect(Object.keys(surface).sort()).toEqual([
      "Database",
      "DatabaseForOracle",
      "GlobalDatabase",
      "InvalidInput",
      "NotFound",
      "TABLE_BACKUP",
      "connectPostgres",
      "createAuthAdapter",
      "inOneTransaction",
      "isStartupParameterRefusal",
      "ping",
      "provideCurrentUser",
      "provideDbClient",
    ]);
  });
});
