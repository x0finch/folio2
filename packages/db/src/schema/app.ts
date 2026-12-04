import type { BalanceKind, ConnectorId } from "@folio/connectors-basic";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth";

// Epoch milliseconds exceed int4; number mode keeps the JS type the ops expose.
const epochMs = (name: string) => bigint(name, { mode: "number" });

// Business account: a tracked balance source. Not the better-auth `account` table in ./auth.
export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    connectorId: text("connector_id").$type<ConnectorId>().notNull(),
    // Chain or venue (Platform) of the account, chosen at creation; account-level, unlike the per-holding `snapshot_balances.platform`.
    platform: text("platform"),
    label: text("label").notNull(),
    // Opaque JSON creds map: secret fields are AES-GCM ciphertext, public/semi plaintext. Completeness is judged in memory by `isComplete`. The column keeps its historical name `enc_credentials`.
    creds: text("enc_credentials"),
    createdAt: epochMs("created_at").notNull(), // epoch ms
    // Non-null = archived (epoch ms): excluded from totals and sync, data kept, reversible.
    archivedAt: epochMs("archived_at"), // epoch ms
    // JSON `AccountSyncIssue`: what went wrong in the last sync, null once one goes cleanly. The
    // round that reported it expires; this stays.
    syncIssue: text("sync_issue"),
  },
  (t) => [index("accounts_user_id_idx").on(t.userId)],
);

export const portfolios = pgTable(
  "portfolios",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: epochMs("created_at").notNull(), // epoch ms
  },
  (t) => [
    index("portfolios_user_id_idx").on(t.userId),
    // The partial unique index is what actually prevents concurrent double defaults; the app-level find-or-create can't (two requests don't share a read-then-insert).
    uniqueIndex("portfolios_user_default_uidx").on(t.userId).where(sql`${t.isDefault}`),
    // Names are unique per user, case- and edge-space-insensitive, so two identical-looking portfolios can't coexist and a double-click create is rejected.
    //
    // `btrim` matters: without it "x" and "x " would be distinct yet look identical.
    //
    // `collate "C"` pins `lower` to ASCII folding whatever the database locale is, so the index and the ops' pre-check agree.
    uniqueIndex("portfolios_user_name_uidx").on(t.userId, sql`lower(btrim(${t.name}) collate "C")`),
  ],
);

// Account to Portfolio membership, one-to-one (UNIQUE(account_id)); going M:N later only drops that index. Deleting an account or portfolio cascades the membership row.
export const portfolioAccounts = pgTable(
  "portfolio_accounts",
  {
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.portfolioId, t.accountId] }),
    // Doubles as the one-to-one lock and the reverse lookup; drop the unique constraint for M:N.
    uniqueIndex("portfolio_accounts_account_uidx").on(t.accountId),
  ],
);

// Soft tags within a Portfolio (M:N via account_tags); an account can only take tags of its own Portfolio. Cascade-deleted with the Portfolio.
export const tags = pgTable(
  "tags",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: epochMs("created_at").notNull(), // epoch ms
  },
  (t) => [
    index("tags_user_id_idx").on(t.userId),
    index("tags_portfolio_id_idx").on(t.portfolioId),
    // Tag names are unique per Portfolio, case-insensitive (lower(name); ops trim first). The real guard against concurrent duplicates.
    uniqueIndex("tags_user_portfolio_name_uidx").on(
      t.userId,
      t.portfolioId,
      sql`lower(${t.name} collate "C")`,
    ),
  ],
);

// Account to Tag (M:N): unlike portfolio_accounts, no UNIQUE(account_id). The account_id index serves clearing an account's tags and reverse lookup.
export const accountTags = pgTable(
  "account_tags",
  {
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.tagId, t.accountId] }),
    index("account_tags_account_id_idx").on(t.accountId),
  ],
);

// Home-screen custom tabs: thin shortcuts to one Connector or one Tag, borrowing its name/colour; at most 3 per user (checked in ops). `connector_id` has no FK (Connectors are code manifests, not rows). `kind` decides which of the three columns is set; ops enforce it, not the DB.
export const tabPins = pgTable(
  "tab_pins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"connector" | "tag" | "account">().notNull(),
    tagId: text("tag_id").references(() => tags.id, { onDelete: "cascade" }), // tag pins
    accountId: text("account_id").references(() => accounts.id, { onDelete: "cascade" }), // account pins
    connectorId: text("connector_id").$type<ConnectorId>(), // connector pins (no FK)
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [index("tab_pins_user_id_idx").on(t.userId)],
);

export const snapshots = pgTable(
  "snapshots",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    takenAt: epochMs("taken_at").notNull(), // epoch ms
    totalUsd: doublePrecision("total_usd").notNull(),
    // Account-level display notes: JSON.stringify(Note[]), parsed on read; display only.
    note: text("note"),
    // Write order: breaks ties between snapshots taken in the same millisecond (the later write wins). Never leaves the package.
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  },
  (t) => [
    // Latest snapshot per account (greatest-n-per-group) walks this index backwards; its prefix also serves plain account lookups and the cascade.
    index("snapshots_account_id_taken_at_idx").on(t.accountId, t.takenAt, t.seq),
  ],
);

export const snapshotBalances = pgTable(
  "snapshot_balances",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => snapshots.id, { onDelete: "cascade" }),
    amount: doublePrecision("amount").notNull(),
    usdValue: doublePrecision("usd_value").notNull(),
    kind: text("kind").$type<BalanceKind>().notNull(),
    // Provider-reported unit price: the frozen raw input to valuation. usd_value is the revalued result; the view derives from amount + self_price + live price + mode, so switching source stays reversible.
    selfPrice: doublePrecision("self_price"),
    // Chain or venue (Platform) reported by the provider; nullable for older rows, where readers fall back to the account's connectorId.
    platform: text("platform"),
    // Token row id minted before the snapshot write; display names live on the Token row. Required: a balance with no identity can't be merged or priced.
    //
    // Deliberately no FK: merge re-points history before deleting the old token, and user-delete cascades (tokens via user_id, snapshot_balances via snapshots) run in unspecified order, so an FK would break them. Snapshots are immutable history and shouldn't block reference-layer maintenance; merge tests guard dangling ids.
    tokenId: text("token_id").notNull(),
    metaJson: text("meta_json"), // JSON.stringify(meta)
    // Balance-level display note: JSON.stringify(single Note), parsed on read.
    note: text("note"),
  },
  (t) => [index("snapshot_balances_snapshot_id_idx").on(t.snapshotId)],
);

// Daily rollup of snapshot totals (one row per account per UTC day), maintained by `SnapshotStore.write` in the same transaction. Long-window curves read it instead of scanning hourly snapshots.
//
// Derived data: `snapshots` is the truth and this table can be recomputed; export omits it and import rebuilds it via `write`.
//
// No user_id: scoped via `account_id` to `accounts.user_id` (reads must join accounts); cascade-deleted with the account.
//
// Each of the four points stores value + time: open/close by taken_at, min/max extremes (ties take the earliest), so per-account curves can plot extremes at their real time.
export const accountDailyTotals = pgTable(
  "account_daily_totals",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    day: epochMs("day").notNull(), // UTC day start, epoch ms
    openUsd: doublePrecision("open_usd").notNull(),
    openAt: epochMs("open_at").notNull(),
    minUsd: doublePrecision("min_usd").notNull(),
    minAt: epochMs("min_at").notNull(),
    maxUsd: doublePrecision("max_usd").notNull(),
    maxAt: epochMs("max_at").notNull(),
    closeUsd: doublePrecision("close_usd").notNull(),
    closeAt: epochMs("close_at").notNull(), // taken_at of the day's last snapshot
  },
  (t) => [primaryKey({ columns: [t.accountId, t.day] })],
);

// Token table: info facet (long TTL) and price facet (short TTL; expired means stale, never deleted, SWR) in one row. Identity is tokens.id (vendor-neutral UUID).
export const tokens = pgTable("tokens", {
  id: text("id").primaryKey(), // UUID
  // Owner: tokens are per-user ("which coins he knows, what he calls them").
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(), // normalised (upper-case)
  name: text("name").notNull(),
  logo: text("logo"), // canonical logo; NULL for provider-only tokens
  providerLogo: text("provider_logo"), // fallback slot: provider-supplied image
  marketCapRank: integer("market_cap_rank"),
  infoExpiresAt: epochMs("info_expires_at").notNull(), // name/logo long TTL
  unitPrice: doublePrecision("unit_price"), // price facet (null = no price yet)
  change24h: doublePrecision("change_24h"),
  priceAsOf: epochMs("price_as_of"),
  priceExpiresAt: epochMs("price_expires_at"), // short TTL; expired reads come back stale
  // User-declared unit price (distinct from the market `unit_price`): used only when the market doesn't know the token, never overwritten by upstream.
  //
  // Lives on `tokens`, so it is one price per token, shared by every manual account holding it.
  selfPrice: doublePrecision("self_price"),
});

// One user's mapping for a namer: "his tk_xxx is <local_name> at <namer>". tokenRef is stored in two columns so the (token_id, namer) index can answer reverse lookups without LIKE.
//
// PK includes user_id: tokens are per-user, so two users holding BTC would collide on (namer, local_name).
//
// The unique index `(user_id, token_id, namer)` is the only real guard for one ref per namer under concurrent writers; `linkRef`'s app check only helps within one request.
//
// Vendor-neutral: the index is on `namer`, not a hardcoded vendor, so it holds for every namer.
export const tokenRefs = pgTable(
  "token_refs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    namer: text("namer").notNull(), // tokenRef left part: evm:1 / bitcoin / binance / coingecko
    localName: text("local_name").notNull(), // right part: native / contract:0x... / issued:... / custom:...
    tokenId: text("token_id")
      .notNull()
      .references(() => tokens.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.namer, t.localName] }),
    // One ref per namer per Token; reverse lookups use this index's prefix.
    uniqueIndex("token_refs_token_id_namer_uidx").on(t.userId, t.tokenId, t.namer),
  ],
);

// Global "on-chain address to what a namer calls it". No user_id: public upstream knowledge, rebuildable, refilled daily by cron; sync reads it locally. A controlled exception to user scoping (see also tokenDailyPrices).
// The table holds two refs, so columns carry an `upstream_` prefix:
// chain_ref is the on-chain tokenRef (its left part is the chain namer); upstream is the upstream namer (not a chain); upstream_local_name is the canonical localName (`issued:bitcoin`).
export const globalTokenRefIndex = pgTable(
  "global_token_ref_index",
  {
    chainRef: text("chain_ref").notNull(), // on-chain ref: evm:1/contract:0x... / solana/contract:...
    upstream: text("upstream").notNull(), // upstream namer: coingecko / coinmarketcap / ... (not a chain)
    upstreamLocalName: text("upstream_local_name").notNull(), // canonical localName: issued:bitcoin
    updatedAt: epochMs("updated_at").notNull(), // time of this refresh; rows aren't deleted, so it shows which weren't refreshed
  },
  (t) => [primaryKey({ columns: [t.chainRef, t.upstream] })],
);

// Per-user KV cache with four key kinds: `warm`, `fx:<currency>`, `platform:<key>` (see oracle cache.ts) and `sync-round:<portfolioId>`. Safe to empty (at most one "who failed last round" is lost). Kept per user so it holds only what this user touched.
//
// `expires_at`: SWR "refetch" for the reference keys (kept, read as stale); a heartbeat for sync rounds (unfinished and expired means the worker died; see domains/sync-rounds.ts).
export const userCache = pgTable(
  "user_cache",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    k: text("k").notNull(),
    v: text("v").notNull(), // JSON.stringify(any value)
    expiresAt: epochMs("expires_at").notNull(), // never deleted on expiry: read as stale (SWR)
  },
  (t) => [primaryKey({ columns: [t.userId, t.k] })],
);

// Historical daily prices, keyed globally by tokenRef (one row = a coin's price on a UTC day). Past prices are immutable, so cached forever with no TTL; today's bucket is mutable and never stored here.
//
// No token_id: it is a per-user random UUID, so keying on it would duplicate history per user and hide source switches (cgk to cmc) as seams. `TokenPriceStore.getDaily(tokenId)` translates in the implementation.
//
// One tokenRef column, not two: only forward lookups (`token_ref = ? AND day_bucket IN (...)`) exist.
//
// Pure cache, rebuildable from upstream.
export const tokenDailyPrices = pgTable(
  "token_daily_prices",
  {
    tokenRef: text("token_ref").notNull(), // full tokenRef, e.g. coingecko/bitcoin
    dayBucket: integer("day_bucket").notNull(), // floor(atMs / 86_400_000), UTC day index
    unitPrice: doublePrecision("unit_price").notNull(), // that day's representative price (USD)
  },
  (t) => [primaryKey({ columns: [t.tokenRef, t.dayBucket] })],
);

// Per-user settings: valuation mode (self price vs source price). Reads have defaults (no row means self-first), so rows are upserted only when settings change.
export const userSettings = pgTable("user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  valuationMode: text("valuation_mode")
    .$type<"self-first" | "source-first">()
    .notNull()
    .default("self-first"),
  // Privacy: blur on-screen amounts when on. Account-level, default off; fail-closed before settings load is the client's job.
  hideBalances: boolean("hide_balances").notNull().default(false),
  updatedAt: epochMs("updated_at").notNull(), // epoch ms
});

// Manual activity ledger (add/reduce/set): the only source of truth for manual holdings; amounts are derived by deriveAmount, not stored. `price` is kept for cost/P&L later.
//
// A manual account's coins are the tokens appearing in its ledger; identity, name, logo and refs live in `tokens` + `token_refs`, declared price in `tokens.self_price`.
export const manualActivity = pgTable(
  "manual_activity",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // Owning token (`tokens.id`). Nullable at DB level (legacy rows), always set by the app. Deleting a token cascades its activity.
    tokenId: text("token_id").references(() => tokens.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"add" | "reduce" | "set">().notNull(),
    amount: doublePrecision("amount").notNull(),
    price: doublePrecision("price"), // unit price (nullable)
    fee: doublePrecision("fee"), // fee in USD (nullable; cost-basis data, not part of quantity folding)
    occurredAt: epochMs("occurred_at").notNull(), // epoch ms
    memo: text("memo"), // user-written memo
    createdAt: epochMs("created_at").notNull(),
  },
  (t) => [
    index("manual_activity_account_id_occurred_at_idx").on(t.accountId, t.occurredAt),
    // The per-token fold (deriveAmount) uses this: activity by token, occurredAt ascending.
    index("manual_activity_token_id_occurred_at_idx").on(t.tokenId, t.occurredAt),
  ],
);

// Per-user data version: bumped by any visible data change, so the browser's persisted query cache asks only this number (`getDataVersion`) and refetches on change.
// Maintained by triggers (appended by hand to migrations; drizzle-kit ignores them), not by write ops, so no op can forget. Which tables bump on which events, and why the rest don't: `tables.ts`.
//
// User-delete cascades are guarded by `EXISTS (SELECT 1 FROM "user" ...)` so triggers don't re-insert version rows and hit the FK.
export const userDataVersion = pgTable("user_data_version", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  version: integer("version").notNull().default(0),
});

// Background job ledger for the app's worker. No owner column: a row is work for the process, and its body names the user it acts for.
export const jobs = pgTable(
  "jobs",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    body: text("body").notNull(),
    // When the job may next be claimed; a claim pushes it out by the lease.
    runAt: epochMs("run_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    // Non-null = buried: kept for inspection, never claimed again.
    deadAt: epochMs("dead_at"),
    lastError: text("last_error"),
  },
  (t) => [index("jobs_due_idx").on(t.runAt, t.id).where(sql`${t.deadAt} is null`)],
);

// The last tick each in-process schedule finished, so a restart neither repeats it nor loses one that fell during downtime.
export const scheduleTicks = pgTable("schedule_ticks", {
  schedule: text("schedule").primaryKey(),
  lastTick: epochMs("last_tick").notNull(),
});

// The assistant (`@folio/bot`): its store, its settings and the owner's model keys. `seq` is the
// write order the kernel reads rows back in; an upsert keeps it, so an updated row stays where it was
// first written.

export const assistantEvents = pgTable(
  "assistant_events",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    kind: text("kind").notNull(),
    thread: text("thread").notNull(),
    provenance: text("provenance").notNull(),
    dueAt: epochMs("due_at").notNull(),
    createdAt: epochMs("created_at").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    claimedAt: epochMs("claimed_at"),
    text: text("text"),
    source: text("source"),
    // JSON of the event's payload.
    payload: text("payload"),
    reason: text("reason"),
    model: text("model"),
    private: boolean("private"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("assistant_events_user_status_due_idx").on(t.userId, t.status, t.dueAt),
  ],
);

export const assistantMessages = pgTable(
  "assistant_messages",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    thread: text("thread").notNull(),
    recipient: text("recipient").notNull(),
    text: text("text").notNull(),
    provenance: text("provenance").notNull(),
    runId: text("run_id").notNull(),
    reply: boolean("reply").notNull(),
    system: boolean("system"),
    urgent: boolean("urgent"),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    dueAt: epochMs("due_at").notNull(),
    createdAt: epochMs("created_at").notNull(),
    sentAt: epochMs("sent_at"),
    reason: text("reason"),
    private: boolean("private"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("assistant_messages_user_status_due_idx").on(t.userId, t.status, t.dueAt),
  ],
);

// A run id repeats when a run cut by a pause is tried again, so rows are keyed by `seq` alone.
export const assistantRuns = pgTable(
  "assistant_runs",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    thread: text("thread").notNull(),
    provenance: text("provenance").notNull(),
    // JSON arrays.
    eventIds: text("event_ids").notNull(),
    startedAt: epochMs("started_at").notNull(),
    endedAt: epochMs("ended_at").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    toolCalls: text("tool_calls").notNull(),
    messageIds: text("message_ids").notNull(),
    summary: text("summary").notNull(),
    topic: text("topic"),
    model: text("model"),
    private: boolean("private"),
  },
  (t) => [index("assistant_runs_user_seq_idx").on(t.userId, t.seq)],
);

export const assistantDocs = pgTable(
  "assistant_docs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    body: text("body").notNull(),
    version: integer("version").notNull(),
    provenance: text("provenance").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.namespace, t.key] })],
);

// Every version ever written, deleted documents' included.
export const assistantDocVersions = pgTable(
  "assistant_doc_versions",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    body: text("body").notNull(),
    version: integer("version").notNull(),
    provenance: text("provenance").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [index("assistant_doc_versions_user_doc_idx").on(t.userId, t.namespace, t.key, t.seq)],
);

// Numbers the assistant keeps over time. Points are rows, not a document body: a document keeps
// every version, so appending one point would copy the whole series again.
export const assistantSeries = pgTable(
  "assistant_series",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    unit: text("unit").notNull(),
    description: text("description").notNull(),
    source: text("source").notNull(),
    provenance: text("provenance").notNull(),
    createdAt: epochMs("created_at").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.name] })],
);

export const assistantSeriesPoints = pgTable(
  "assistant_series_points",
  {
    userId: text("user_id").notNull(),
    series: text("series").notNull(),
    at: epochMs("at").notNull(),
    value: doublePrecision("value").notNull(),
    source: text("source"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.series, t.at] }),
    foreignKey({
      columns: [t.userId, t.series],
      foreignColumns: [assistantSeries.userId, assistantSeries.name],
    }).onDelete("cascade"),
  ],
);

// The assistant's own text files: pages it saved, scripts it keeps, reports it wrote.
export const assistantFiles = pgTable(
  "assistant_files",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: text("content").notNull(),
    // UTF-8 bytes, kept so the limits need not read every file's content.
    size: integer("size").notNull(),
    provenance: text("provenance").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.path] })],
);

// What a file held each time it was written with its history kept (the memory page): the way back
// from a wrong edit, whoever made it.
export const assistantFileVersions = pgTable(
  "assistant_file_versions",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: text("content").notNull(),
    provenance: text("provenance").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [index("assistant_file_versions_user_path_idx").on(t.userId, t.path, t.seq)],
);

export const assistantSettings = pgTable("assistant_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  // A model reference (`<provider>:<model id>`); null until the owner picks one.
  defaultModel: text("default_model"),
  // IANA zone; null reads as UTC.
  timeZone: text("time_zone"),
  // ISO 4217 code the assistant reports in besides USD; null reads as USD.
  currency: text("currency"),
  // What the owner calls the assistant; null until they name it.
  name: text("name"),
  // A model reference for small jobs (condensing, tidying memory); null runs them on the default.
  choreModel: text("chore_model"),
  updatedAt: epochMs("updated_at").notNull(),
});

export const modelKeys = pgTable(
  "model_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // AES-GCM ciphertext under SECRETS_KEY.
    sealedKey: text("sealed_key").notNull(),
    last4: text("last4").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
    checkedAt: epochMs("checked_at"),
    checkOk: boolean("check_ok"),
    checkDetail: text("check_detail"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

// Where the assistant reaches its owner outside the app, one row per kind. A row with no `linked_at`
// is waiting for the owner to prove the destination is theirs (a code sent there, or sent from it).
export const assistantChannels = pgTable(
  "assistant_channels",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    // The verified address, the linked chat, the webhook URL; null until known.
    target: text("target"),
    // A name the owner recognises it by (a Telegram bot's username).
    label: text("label"),
    // AES-GCM ciphertext under SECRETS_KEY: a bot token or a signing secret.
    sealedSecret: text("sealed_secret"),
    secretLast4: text("secret_last4"),
    // The inbound path id, and the SHA-256 of the secret header an inbound call must carry.
    hookId: text("hook_id").unique(),
    hookSecretHash: text("hook_secret_hash"),
    // SHA-256 of the one-time linking code.
    linkCodeHash: text("link_code_hash"),
    linkExpiresAt: epochMs("link_expires_at"),
    linkedAt: epochMs("linked_at"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: epochMs("created_at").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.kind] }),
    uniqueIndex("assistant_channels_user_default_uidx").on(t.userId).where(sql`${t.isDefault}`),
  ],
);

// An address outside services call to wake the assistant: the path carries a token, and only its
// SHA-256 is kept. `watchId` names the assistant's watch the call belongs to.
export const assistantInboxes = pgTable(
  "assistant_inboxes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    watchId: text("watch_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: epochMs("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.watchId] })],
);

// A token another app (an AI client speaking MCP) presents to read this user's portfolio. Only its
// SHA-256 is kept; `last4` is what the owner sees of it afterwards.
export const accessTokens = pgTable(
  "access_tokens",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    last4: text("last4").notNull(),
    createdAt: epochMs("created_at").notNull(),
    lastUsedAt: epochMs("last_used_at"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

// Remote MCP servers the owner connected. `tools` is the JSON list last read from the server, so a
// run offers them without asking the server first.
export const assistantMcpServers = pgTable(
  "assistant_mcp_servers",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    // AES-GCM ciphertext under SECRETS_KEY: the bearer token, when the server needs one.
    sealedToken: text("sealed_token"),
    tokenLast4: text("token_last4"),
    enabled: boolean("enabled").notNull().default(false),
    tools: text("tools").notNull().default("[]"),
    checkedAt: epochMs("checked_at"),
    checkError: text("check_error"),
    createdAt: epochMs("created_at").notNull(),
    updatedAt: epochMs("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.name] })],
);
