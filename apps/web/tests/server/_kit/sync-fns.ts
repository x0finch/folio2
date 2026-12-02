import type { Balance } from "@folio/connectors-basic";
import type { AccountSafe } from "@folio/db";
import { Account, type AccountSyncResult, BalanceSource } from "@folio/sync";
import { Effect, Layer } from "effect";
import { runForUser } from "@/lib/server/runtime";
import { makeSyncServicesLayer } from "@/lib/server/sync/deps";
import { catalogueJob } from "@/lib/server/sync/reference";

// Only balance fetching is swapped (the one step that goes out to the network); accounts, snapshots,
// token minting and revaluation use the real wiring and a real database.

export interface SyncJob {
  account: AccountSafe;
  balances: Balance[];
}

/** Syncs one account through the production assembly, with `balances` as what the provider reported. */
export const syncOne = async (userId: string, job: SyncJob): Promise<AccountSyncResult> =>
  runForUser(
    userId,
    Account.syncAccount(userId, job.account, null).pipe(
      Effect.provide(
        Layer.succeed(BalanceSource, {
          fetch: () =>
            Effect.succeed({
              status: "ok" as const,
              balances: job.balances,
              totalUsd: job.balances.reduce((sum, b) => sum + b.value, 0),
            }),
        }),
      ),
      Effect.provide(makeSyncServicesLayer()),
    ),
  );

/** Runs one `catalogue` job through the same handler production uses. */
export const refreshCatalogueFor = (userId: string): Promise<void> =>
  Effect.runPromise(catalogueJob.bind({ userId }).run);
