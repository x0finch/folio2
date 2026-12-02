import type { InferSelectModel } from "drizzle-orm";
import type {
  accounts,
  portfolios,
  snapshotBalances,
  snapshots,
  tabPins,
  tags,
  userSettings,
} from "./app";

export type Account = InferSelectModel<typeof accounts>;
// Public-safe shape: never includes creds (the client gets the safeView projection).
// The sync issue has its own reads (`listSyncIssues`).
export type AccountSafe = Omit<Account, "creds" | "syncIssue">;

export type Portfolio = InferSelectModel<typeof portfolios>;

export type Tag = InferSelectModel<typeof tags>;

export type TabPin = InferSelectModel<typeof tabPins>;

// `seq` is the package-private write order, not part of a snapshot.
export type Snapshot = Omit<InferSelectModel<typeof snapshots>, "seq">;
export type SnapshotBalance = InferSelectModel<typeof snapshotBalances>;

export type UserSettings = InferSelectModel<typeof userSettings>;
// Valuation modes (same set as @folio/oracle's ValuationMode; declared here so db doesn't depend on oracle).
export type ValuationMode = "self-first" | "source-first";
