// DbClient and CurrentUser are exported as types only: exporting the Tags would let outside code bypass the wrappers or run as any user. Assembly uses the provide* combinators.
export { type DbClient, provideDbClient } from "./client";
// The connection is opaque: it can be provided, handed to better-auth, migrated (`@folio/db/migrate`), pinged and closed, nothing else.
export {
  connectPostgres,
  createAuthAdapter,
  isStartupParameterRefusal,
  type PgConnection,
  ping,
} from "./connect";
export { type CurrentUser, provideCurrentUser } from "./current-user";
// Tickets: `Database` is per-user; `GlobalDatabase` holds ops with no owner; `DatabaseForOracle` is for @folio/oracle only and deliberately not on `Database`, so no handler can edit token rows directly.
export {
  type CacheStore,
  Database,
  DatabaseForOracle,
  type DbRequest,
  GlobalDatabase,
  type GlobalRefIndexStore,
  inOneTransaction,
  type TokenPriceStore,
  type TokenStore,
} from "./database";
export type { AccessTokenInfo } from "./domains/access-tokens";
export type {
  AccountRawCreds,
  AccountSyncIssue,
  AccountWithPortfolio,
  CreateAccountInput,
} from "./domains/accounts";
export type {
  AssistantChange,
  AssistantChannelRow,
  AssistantDoc,
  AssistantEvent,
  AssistantEventQuery,
  AssistantFile,
  AssistantFileInfo,
  AssistantFileVersionInfo,
  AssistantMcpServerInput,
  AssistantMcpServerRow,
  AssistantMessage,
  AssistantMessageQuery,
  AssistantRun,
  AssistantSettingsPatch,
  AssistantSettingsView,
  ModelKeyInput,
  ModelKeyRow,
} from "./domains/assistant";
export type { CacheEntry, CacheWrite } from "./domains/cache";
export type { RefIndexDiffCounts } from "./domains/global-ref-index";
export type { ClaimedJob, NewJob } from "./domains/jobs";
export type {
  ManualActivity,
  ManualActivityInput,
  ManualActivityKind,
  ManualActivityPatch,
  ManualBatchPlan,
  ManualHolding,
} from "./domains/manual";
export type { PortfolioMembership } from "./domains/portfolios";
export type { UserSettingsView } from "./domains/settings";
export type {
  BalanceRawRow,
  SnapshotBalanceInput,
  SnapshotBalanceView,
  SnapshotRawRow,
  SnapshotRawRows,
  SnapshotTotal,
  SnapshotWithBalances,
  WriteSnapshotInput,
} from "./domains/snapshots";
export type {
  OpenSyncRoundResult,
  SyncFailure,
  SyncRoundAccount,
  SyncRoundAccountStatus,
  SyncRoundEntry,
  SyncRoundRecord,
  SyncRoundTrigger,
} from "./domains/sync-rounds";
export type { TabPinInput } from "./domains/tab-pins";
export type { AccountTagLink, CreateTagInput } from "./domains/tags";
export type { ExportToken, ImportTokenInput } from "./domains/transfer";
export { InvalidInput, NotFound } from "./errors";
// Plain data: which section of the export file carries each owned table, or why none does.
export { type BackupClass, TABLE_BACKUP } from "./schema/tables";
export type {
  Account,
  AccountSafe,
  Snapshot,
  SnapshotBalance,
  TabPin,
  Tag,
  UserSettings,
  ValuationMode,
} from "./schema/types";
