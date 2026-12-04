// Every table in the schema, classified once. `tests/data-version.test.ts` fails when a schema table is missing here, and `scripts/data-version-triggers.ts` generates the data-version triggers from it.
// No imports: the trigger script runs under plain `node`, which can't resolve the schema's extensionless imports.

export type DataVersionEvent = "insert" | "update" | "delete";

export type TableClass =
  /** Has its own `user_id`; each event bumps that user's data version. */
  | {
      readonly kind: "own";
      readonly events: readonly DataVersionEvent[];
      /** Only an UPDATE that really changes one of these columns bumps. */
      readonly whenChanged?: readonly string[];
    }
  /** Owned through `parent` (which has `user_id`) via `fk`; the trigger looks the owner up there. */
  | {
      readonly kind: "via";
      readonly events: readonly DataVersionEvent[];
      readonly parent: string;
      readonly fk: string;
    }
  /** Owned by a user, deliberately without a trigger. */
  | { readonly kind: "exempt"; readonly reason: string }
  /** Not owned by any user. */
  | { readonly kind: "unowned"; readonly reason: string };

const ALL_EVENTS: readonly DataVersionEvent[] = ["insert", "update", "delete"];

const own = (): TableClass => ({ kind: "own", events: ALL_EVENTS });
const ownWhenChanged = (columns: readonly string[]): TableClass => ({
  kind: "own",
  events: ["update"],
  whenChanged: columns,
});
const via = (parent: string, fk: string, events = ALL_EVENTS): TableClass => ({
  kind: "via",
  events,
  parent,
  fk,
});
const exempt = (reason: string): TableClass => ({ kind: "exempt", reason });
// Narrow, so `BackupTable` can tell unowned tables apart by type.
const unowned = (reason: string) => ({ kind: "unowned", reason }) as const;

const WRITTEN_WITH_SNAPSHOT = "written with its snapshot, whose trigger already bumps";
const ASSISTANT = "the assistant writes on every run, and none of it is portfolio data";
const AUTH = "better-auth sessions and login methods, not dashboard data";

// Triggered tables first, in the order the installed migration creates their triggers: the generated block must stay byte-identical to it.
export const TABLES = {
  accounts: own(),
  portfolios: own(),
  tags: own(),
  tab_pins: own(),
  user_settings: own(),
  // The only snapshot UPDATE is pruneNotes on old snapshots, which are off-screen.
  snapshots: via("accounts", "account_id", ["insert", "delete"]),
  account_tags: via("accounts", "account_id"),
  manual_activity: via("accounts", "account_id"),
  portfolio_accounts: via("portfolios", "portfolio_id"),
  // Inserts and deletes are reference data arriving or leaving, and price / info refreshes aren't edits.
  tokens: ownWhenChanged(["symbol", "name", "self_price"]),

  snapshot_balances: exempt(WRITTEN_WITH_SNAPSHOT),
  account_daily_totals: exempt(WRITTEN_WITH_SNAPSHOT),
  user_cache: exempt("derived cache; safe to empty"),
  token_refs: exempt("refreshed with prices and info; the prices job bumps its users itself"),
  user_data_version: exempt("the version counter itself"),
  assistant_events: exempt(ASSISTANT),
  assistant_messages: exempt(ASSISTANT),
  assistant_runs: exempt(ASSISTANT),
  assistant_docs: exempt(ASSISTANT),
  assistant_doc_versions: exempt(ASSISTANT),
  assistant_series: exempt(ASSISTANT),
  assistant_series_points: exempt(ASSISTANT),
  assistant_settings: exempt(ASSISTANT),
  model_keys: exempt(ASSISTANT),
  assistant_channels: exempt(ASSISTANT),
  assistant_files: exempt(ASSISTANT),
  assistant_file_versions: exempt(ASSISTANT),
  assistant_mcp_servers: exempt(ASSISTANT),
  assistant_inboxes: exempt(ASSISTANT),
  access_tokens: exempt("who may read, not what is held; every use stamps it"),
  session: exempt(AUTH),
  account: exempt(AUTH),
  passkey: exempt(AUTH),

  user: unowned("the owner itself; deleting it cascades to every owned row"),
  verification: unowned("better-auth verification tokens, before a user exists"),
  global_token_ref_index: unowned("public upstream knowledge, shared by every user"),
  token_daily_prices: unowned("historical prices keyed by tokenRef, shared by every user"),
  jobs: unowned("work for the process; the body names the user it acts for"),
  schedule_ticks: unowned("process schedules"),
} satisfies Record<string, TableClass>;

/** What a backup does with a user's table: its rows travel in the export file's `section` records, or stay behind for `excluded`. */
export type BackupClass = { readonly section: string } | { readonly excluded: string };

type BackupTable = {
  [K in keyof typeof TABLES]: (typeof TABLES)[K] extends { kind: "unowned" } ? never : K;
}[keyof typeof TABLES];

const section = (type: string): BackupClass => ({ section: type });
const excluded = (reason: string): BackupClass => ({ excluded: reason });

const NOT_PORTFOLIO_DATA = "assistant conversations, runs and settings are not portfolio data";

// Every owned table decides here, so a new one fails typecheck until it does; the web app's export test checks each section exists.
export const TABLE_BACKUP = {
  tokens: section("token"),
  token_refs: section("token"),
  portfolios: section("portfolio"),
  accounts: section("account"),
  portfolio_accounts: section("portfolioMember"),
  tags: section("tag"),
  account_tags: section("accountTag"),
  snapshots: section("snapshot"),
  snapshot_balances: section("snapshot"),
  manual_activity: section("manualActivity"),
  tab_pins: section("tabPin"),
  user_settings: section("settings"),

  account_daily_totals: excluded("derived from snapshots, rebuilt as they are imported"),
  user_cache: excluded("derived cache, recomputed after the next change"),
  user_data_version: excluded("a change counter that means something only in this database"),
  assistant_events: excluded(NOT_PORTFOLIO_DATA),
  assistant_messages: excluded(NOT_PORTFOLIO_DATA),
  assistant_runs: excluded(NOT_PORTFOLIO_DATA),
  assistant_docs: excluded(NOT_PORTFOLIO_DATA),
  assistant_doc_versions: excluded(NOT_PORTFOLIO_DATA),
  assistant_series: excluded(NOT_PORTFOLIO_DATA),
  assistant_series_points: excluded(NOT_PORTFOLIO_DATA),
  assistant_settings: excluded(NOT_PORTFOLIO_DATA),
  model_keys: excluded("sealed with this instance's SECRETS_KEY; keys never leave the server"),
  assistant_channels: excluded(
    "sealed with this instance's SECRETS_KEY, and each one is proven again on a new instance",
  ),
  assistant_files: excluded(NOT_PORTFOLIO_DATA),
  assistant_file_versions: excluded(NOT_PORTFOLIO_DATA),
  assistant_mcp_servers: excluded("tokens are sealed with this instance's SECRETS_KEY"),
  assistant_inboxes: excluded("an address is only good on the instance that issued it"),
  access_tokens: excluded("a token is only good on the instance that issued it"),
  session: excluded(AUTH),
  account: excluded(AUTH),
  passkey: excluded(AUTH),
} satisfies Record<BackupTable, BackupClass>;
