import type { Balance, Note } from "@folio/connectors-basic";
import type { SyncFailure } from "@folio/db";
import type { KeptWallet, UnreadWallet, UpstreamFailure } from "@folio/upstream-basic";

export type FetchOutcome =
  | {
      status: "ok";
      balances: Balance[];
      totalUsd: number;
      note?: Note[];
      unread?: readonly UnreadWallet[];
      missed?: readonly UnreadWallet[];
      kept?: readonly KeptWallet[];
    }
  | { status: "needs-credentials" };

export type OkOutcome = Extract<FetchOutcome, { status: "ok" }>;

export interface SyncLogger {
  debug(message: string, properties?: Record<string, unknown>): void;
  info(message: string, properties?: Record<string, unknown>): void;
  warning(message: string, properties?: Record<string, unknown>): void;
  error(message: string, properties?: Record<string, unknown>): void;
}

/** `manual`: no upstream, nothing for the user to do; `missing-credentials`: the user should finish entering them. */
export type SyncSkipReason = "manual" | "missing-credentials";

export interface AccountSyncResult {
  accountId: string;
  ok: boolean;
  skipped?: boolean; // skipped, not a failure
  skipReason?: SyncSkipReason;
  snapshotId?: string;
  totalUsd?: number;
  failure?: SyncFailure;
  /** On a rate-limited failure: how long the upstream asked to wait, when it said. */
  retryAfterMs?: number;
  /** On ok: wallets not read this time, whose last known rows were written again. */
  unread?: UnreadWalletResult[];
  /** On ok: wallets that failed for a reason waiting won't fix; they show nothing until it is. */
  missed?: UnreadWalletResult[];
}

export interface UnreadWalletResult {
  name: string;
  /** Its `walletOf` key, which the app names and a later fetch can ask for again. */
  wallet: string;
  /** How long the upstream asked to wait before reading it again, when it said. */
  retryAfterMs?: number;
  /** When the carried rows were read; absent when there were none to carry. */
  since?: number;
  failure: UpstreamFailure;
}
