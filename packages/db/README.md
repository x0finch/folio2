# `@folio/db`

The database: Postgres through Drizzle, behind one `Database` ticket for user-scoped ops, `GlobalDatabase` for the two unscoped tables, and `DatabaseForOracle`. Needs PostgreSQL 16+ (`pg_input_is_valid`).

```ts
import { connectPostgres, Database, provideCurrentUser, provideDbClient } from "@folio/db";
import { migratePostgres } from "@folio/db/migrate";

const connection = connectPostgres(process.env.DATABASE_URL); // once per process; a postgres.js pool
await migratePostgres(connection);                            // at start-up; no-op when current

effect.pipe(Effect.provide(Database.layer), provideCurrentUser(userId), provideDbClient(connection));
```

Tests use `connectPglite(new PGlite())` + `migratePglite` from `@folio/db/pglite`; everything else is identical. `@electric-sql/pglite` is a devDependency here, so a package using that entry lists it itself. `FOLIO_TEST_POSTGRES_URL=postgres://… pnpm --filter @folio/db test` runs the same suite against a real server through postgres.js; CI does both.

Schema changes: edit `src/schema/`, then `pnpm --filter @folio/db db:generate` (never `drizzle-kit migrate` / `push`). A new table with an owner must be decided in or out of the data-version triggers (`scripts/data-version-triggers.ts`); append `pnpm --filter @folio/db db:triggers` output to the generated migration.

The first migration was written from the SQLite (D1) schema this package used before; the table below records each column's translation.

## Column types

Rule: the TypeScript type the ops expose never changes. Within that, the native type when behaviour is identical; the old representation when a native type would change values or ordering.

| SQLite | Postgres | Columns | Why |
| --- | --- | --- | --- |
| `integer` (epoch ms) | `bigint`, number mode | every `*_at`, `account_daily_totals.day` | Exposed as `number` and compared numerically; exceeds `int4`. A `timestamptz` would change the exposed type and round-trip through `Date`. |
| `integer` (small) | `integer` | `sort_order`, `market_cap_rank`, `day_bucket`, `user_data_version.version`, `passkey.counter` | Fit `int4` by orders of magnitude. |
| `integer` boolean | `boolean` | `is_default`, `hide_balances`, `email_verified`, `backed_up` | Already `boolean` in TypeScript. |
| `integer` timestamp (seconds) | `timestamp with time zone` | better-auth tables | What better-auth's own Postgres schema uses; still `Date`. Keeps milliseconds, which SQLite truncated. |
| `real` | `double precision` | amounts, USD values, prices | Same IEEE-754 double. `numeric` would return strings and change arithmetic. |
| `text` | `text` | ids, names, enums-as-text | — |
| `text` holding JSON | `text` (not `jsonb`) | `accounts.enc_credentials`, `snapshots.note`, `snapshot_balances.note`, `snapshot_balances.meta_json`, `user_cache.v` | See below. |

Why the JSON columns stay `text`. `jsonb` re-serialises: it sorts object keys, drops duplicate keys and rejects `\u0000` and lone surrogates.

- `enc_credentials`, `note`, `meta_json` are exposed as raw strings (`getRawCreds`, `SnapshotRawRow`, `SnapshotBalance.metaJson`), and import matches an account on `creds` by string equality. A re-serialised value is a different value.
- `user_cache.v` is exposed parsed, but holds third-party strings (token names) that legitimately contain escapes `jsonb` refuses, and the stores treat an unparsable value as a miss rather than an error. Sync rounds edit it in SQL through the `json` type (validated, order-preserving), not `jsonb`, because the app shows a round's accounts in the order they were written (`domains/sync-rounds.ts`).

Decimal amounts are doubles on both sides, not decimal strings, so there is nothing to convert.

## What had no direct equivalent

| SQLite | Postgres |
| --- | --- |
| `rowid` as "later write wins" tie-break between same-millisecond snapshots | `snapshots.seq bigint generated always as identity`. Package-private: left out of `Snapshot` and of every select. |
| One writer at a time (every batch was implicitly serialised) | Transactions of one user queue on `pg_advisory_xact_lock` (`database.ts`). Without it, concurrent same-hour syncs leave several snapshots in the hour. |
| `lower()` folds ASCII only, text compares bytewise | `lower(… collate "C")` in the two name-uniqueness indexes and their pre-checks, so the result doesn't depend on the database locale. Other text ordering is a tie-break on UUIDs or a keyset walk that only has to agree with itself. |
| Bare column in `ON CONFLICT DO UPDATE` = the stored row | Must be table-qualified (ambiguous with `excluded` otherwise). |
| `min(a, b)` / `max(a, b)` scalars | `least` / `greatest`. |
| `json_extract` / `json_set` / `json_each` / `json_valid` | `->>`, an order-preserving `jsonSet` built on `json_each … with ordinality` + `json_object_agg`, `json_each`, `pg_input_is_valid` under `CASE`. |
| `UPDATE … FROM json_each(?)` | `UPDATE … FROM jsonb_to_recordset(?::jsonb)`. |
| Multi-row upsert may touch a row twice (last wins) | Rejected by Postgres; rows are deduplicated first, keeping the last. |
| `count()` / `min()` / `max()` return numbers | Read through drizzle's aggregate helpers or `Number(…)`; raw `execute` returns `bigint` as a string under postgres.js. |
| ~100 bind parameters per statement | 65,535. Chunk sizes are 1,000–10,000 and exist only where a list is not bounded by a constant. |
| Text may contain NUL | Postgres `text` cannot. A NUL in a label, symbol or memo fails the write; JSON-encoded values are unaffected (escaped). |
| A fractional number is stored as-is in an integer column; NaN becomes NULL | A fractional value fails an integer column; NaN is stored as NaN. |

## Tables, indexes, constraints

All foreign keys are `ON DELETE CASCADE`. `PK` = primary key, `U` = unique.

| Table | Keys and indexes |
| --- | --- |
| `user` | PK `id`; U `email` |
| `session` | PK `id`; U `token`; FK `user_id` → `user` |
| `account` | PK `id`; FK `user_id` → `user` |
| `verification` | PK `id` |
| `passkey` | PK `id`; FK `user_id` → `user` |
| `accounts` | PK `id`; FK `user_id` → `user`; `accounts_user_id_idx (user_id)` |
| `portfolios` | PK `id`; FK `user_id` → `user`; `portfolios_user_id_idx (user_id)`; U `portfolios_user_default_uidx (user_id) WHERE is_default`; U `portfolios_user_name_uidx (user_id, lower(btrim(name) collate "C"))` |
| `portfolio_accounts` | PK `(portfolio_id, account_id)`; FKs → `portfolios`, `accounts`; U `portfolio_accounts_account_uidx (account_id)` |
| `tags` | PK `id`; FKs `user_id` → `user`, `portfolio_id` → `portfolios`; `tags_user_id_idx`; `tags_portfolio_id_idx`; U `tags_user_portfolio_name_uidx (user_id, portfolio_id, lower(name collate "C"))` |
| `account_tags` | PK `(tag_id, account_id)`; FKs → `tags`, `accounts`; `account_tags_account_id_idx (account_id)` |
| `tab_pins` | PK `id`; FKs `user_id` → `user`, `tag_id` → `tags`, `account_id` → `accounts`; `tab_pins_user_id_idx` |
| `snapshots` | PK `id`; FK `account_id` → `accounts`; `snapshots_account_id_taken_at_idx (account_id, taken_at, seq)`. The separate `(account_id)` index is gone: it was a prefix of this one. |
| `snapshot_balances` | PK `id`; FK `snapshot_id` → `snapshots`; `snapshot_balances_snapshot_id_idx`; `token_id` deliberately has no FK (see schema) |
| `account_daily_totals` | PK `(account_id, day)`; FK `account_id` → `accounts` |
| `tokens` | PK `id`; FK `user_id` → `user` |
| `token_refs` | PK `(user_id, namer, local_name)`; FKs `user_id` → `user`, `token_id` → `tokens`; U `token_refs_token_id_namer_uidx (user_id, token_id, namer)` |
| `global_token_ref_index` | PK `(chain_ref, upstream)` |
| `user_cache` | PK `(user_id, k)`; FK `user_id` → `user` |
| `token_daily_prices` | PK `(token_ref, day_bucket)` |
| `user_settings` | PK `user_id`; FK → `user` |
| `manual_activity` | PK `id`; FKs `account_id` → `accounts`, `token_id` → `tokens`; `manual_activity_account_id_occurred_at_idx`; `manual_activity_token_id_occurred_at_idx` |
| `user_data_version` | PK `user_id`; FK → `user` |
| `assistant_events`, `assistant_messages` | PK `(user_id, id)`; FK `user_id` → `user`; `(user_id, status, due_at)` index; `seq` identity keeps first-write order |
| `assistant_runs`, `assistant_doc_versions` | PK `seq` (identity); FK `user_id` → `user`; `(user_id, …, seq)` index. Append-only |
| `assistant_docs` | PK `(user_id, namespace, key)`; FK `user_id` → `user` |
| `assistant_settings` | PK `user_id`; FK → `user` |
| `model_keys` | PK `(user_id, provider)`; FK `user_id` → `user`; `sealed_key` is AES-GCM ciphertext made by the app |

The assistant tables have no data-version trigger: the assistant writes on every run and none of it is portfolio data the browser caches.

Triggers (PL/pgSQL, `AFTER … FOR EACH ROW`): three functions, `data_version_bump_own` (table has `user_id`), `data_version_bump_via_accounts`, `data_version_bump_via_portfolios` (owner looked up through the parent), attached as `<table>_data_version_<event>` to the same tables and events as before; `tokens` only on a real change of `symbol` / `name` / `self_price` (`IS DISTINCT FROM`). Postgres keeps triggers across `ALTER TABLE`, so the SQLite "drop and recreate around a table rebuild" procedure is gone.
