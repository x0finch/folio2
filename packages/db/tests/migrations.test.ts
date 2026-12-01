import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { handleOf, rowsOf } from "../src/connect";
import { connectPglite, migratePglite } from "../src/pglite";
import { rows } from "./harness";

// The migrations: they apply to an empty database, and applying it again changes nothing (start-up runs the migrator every time).

const APP_TABLES = [
  "account_daily_totals",
  "account_tags",
  "accounts",
  "assistant_doc_versions",
  "assistant_docs",
  "assistant_events",
  "assistant_messages",
  "assistant_runs",
  "assistant_settings",
  "global_token_ref_index",
  "jobs",
  "manual_activity",
  "model_keys",
  "portfolio_accounts",
  "portfolios",
  "schedule_ticks",
  "snapshot_balances",
  "snapshots",
  "tab_pins",
  "tags",
  "token_daily_prices",
  "token_refs",
  "tokens",
  "user_cache",
  "user_data_version",
  "user_settings",
];
const AUTH_TABLES = ["account", "passkey", "session", "user", "verification"];

const tableNames = async (): Promise<string[]> =>
  (
    await rows<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
    )
  ).map((r) => r.table_name);

describe("migrations", () => {
  it("an empty database gets every table", async () => {
    expect(await tableNames()).toEqual([...APP_TABLES, ...AUTH_TABLES].sort());
  });

  it("applying again is a no-op: nothing is re-run, nothing is recorded twice", async () => {
    const fresh = connectPglite(new PGlite());
    const applied = () =>
      rowsOf<{ n: number }>(
        handleOf(fresh),
        sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
      );
    await migratePglite(fresh);
    const first = await applied();
    await handleOf(fresh).execute(
      sql`insert into "user" (id, name, email, created_at, updated_at) values ('u', 'u', 'u@example.com', now(), now())`,
    );
    await migratePglite(fresh);
    await migratePglite(fresh);
    expect(await applied()).toEqual(first);
    expect(first[0]?.n).toBeGreaterThan(0);
    // Data written between runs survives: the second run didn't recreate anything.
    expect(await rowsOf(handleOf(fresh), sql`select id from "user"`)).toEqual([{ id: "u" }]);
    await fresh.close();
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
