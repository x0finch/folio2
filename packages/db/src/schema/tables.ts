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
const unowned = (reason: string): TableClass => ({ kind: "unowned", reason });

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
  assistant_settings: exempt(ASSISTANT),
  model_keys: exempt(ASSISTANT),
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
