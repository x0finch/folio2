import { afterEach, describe, expect, it, vi } from "vitest";

// Against a Postgres server, migrations run on their own one-connection client without the statement
// timeout (an index build may outlast it), which is closed before the serving pool opens.
// `DATABASE_PREPARE=false` reaches both.

interface Opened {
  options: Record<string, unknown>;
  closed: boolean;
  connection: object;
}
const opened = vi.hoisted(() => [] as Opened[]);
const migrated = vi.hoisted(() => [] as unknown[]);
const migrationFolders = vi.hoisted(() => [] as (string | undefined)[]);
const refusals = vi.hoisted(() => ({ left: 0 }));

vi.mock("@folio/db", () => ({
  isStartupParameterRefusal: (error: unknown) =>
    error instanceof Error && error.message.includes("unsupported startup parameter"),
  connectPostgres: (_url: string, options: Record<string, unknown>) => {
    const connection = {
      close: async () => {
        entry.closed = true;
      },
    };
    const entry = { options, closed: false, connection };
    opened.push(entry);
    return connection;
  },
}));
vi.mock("@folio/db/migrate", () => ({
  migratePostgres: async (connection: unknown, folder?: string) => {
    if (refusals.left > 0) {
      refusals.left -= 1;
      throw new Error("unsupported startup parameter: statement_timeout");
    }
    migrated.push(connection);
    migrationFolders.push(folder);
  },
}));

const { databaseConnection, openDatabase } = await import("@/lib/server/platform/database");

afterEach(() => {
  opened.length = 0;
  migrated.length = 0;
  migrationFolders.length = 0;
  vi.unstubAllEnvs();
});

describe("openDatabase on Postgres", () => {
  it("migrates the build's migration files on a separate untimed connection, closes it, then opens the pool", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://folio@db:5432/folio");
    vi.stubEnv("DATABASE_POOL_MAX", "7");
    await openDatabase("/app/dist/migrations");

    expect(opened.map((entry) => entry.options)).toEqual([
      { max: 1, prepare: true, statementTimeoutMs: 0, sessionTimeouts: true },
      { max: 7, prepare: true, sessionTimeouts: true },
    ]);
    expect(migrated).toEqual([opened[0]?.connection]);
    expect(migrationFolders).toEqual(["/app/dist/migrations"]);
    expect(opened[0]?.closed).toBe(true);
    expect(opened[1]?.closed).toBe(false);
    expect(databaseConnection()).toBeDefined();
  });

  it("a pooler that refuses the timeout parameters is served without them", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://folio@pooler:6543/folio");
    refusals.left = 1;
    await openDatabase();

    expect(opened.map((entry) => entry.options.sessionTimeouts)).toEqual([true, false, false]);
    expect(opened.map((entry) => entry.closed)).toEqual([true, true, false]);
    expect(migrated).toEqual([opened[1]?.connection]);
  });

  it("DATABASE_PREPARE=false turns prepared statements off on both", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://folio@pooler:6543/folio");
    vi.stubEnv("DATABASE_PREPARE", "false");
    await openDatabase();
    expect(opened.map((entry) => entry.options.prepare)).toEqual([false, false]);
  });
});
