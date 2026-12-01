import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { provideCurrentUser } from "../../src/current-user";
import { provideDbClient } from "../../src/pg/client";
import { handleOf, type PgConnection, rowsOf } from "../../src/pg/connect";
import { Database, DatabaseForOracle, GlobalDatabase } from "../../src/pg/database";
import { connectPglite, migratePglite } from "../../src/pg/pglite";
import { connection } from "./harness";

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
