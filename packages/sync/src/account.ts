import { type Balance, walletOf } from "@folio/connectors-basic";
import type { AccountSafe } from "@folio/db";
import { failureOf, retryAfterOf } from "@folio/upstream-basic";
import { Clock, Effect } from "effect";
import { depError, type SyncDepError } from "./errors";
import { platformOf } from "./platform";
import { fetchBalancesWithRetry } from "./retry";
import { SnapshotStore, type SyncServices, TokenOracle } from "./services";
import type { AccountSyncResult, OkOutcome, UnreadWalletResult } from "./types";

// Errors never escape: a failed account becomes ok:false so other accounts continue.

// Best-effort step: log a warning and fall back; recognise and revalue degrade independently.
const bestEffort = <A>(
  effect: Effect.Effect<A, SyncDepError, SyncServices>,
  fallback: A,
  message: string,
): Effect.Effect<A, never, SyncServices> =>
  effect.pipe(
    Effect.catch((e) =>
      Effect.logWarning(message).pipe(Effect.annotateLogs("error", e.message), Effect.as(fallback)),
    ),
  );

// Balance contract uses `value`; the snapshot layer keeps the `usdValue` column.
const toSnapshotRows = (
  balances: Balance[],
  connectorId: string,
  idByRef: ReadonlyMap<string, string>,
) =>
  balances.map((b) => ({
    amount: b.amount,
    usdValue: b.value,
    kind: b.kind,
    // Platform is computed once at write time; readers only read the column.
    platform: platformOf(b.tokenRef, connectorId),
    selfPrice: b.selfPrice,
    // Mint answer frozen into the snapshot (the same one used for revaluation).
    tokenId: b.tokenRef ? idByRef.get(b.tokenRef) : undefined,
    // meta exists only on defi/perp kinds; narrow with `in`.
    meta: "meta" in b ? b.meta : undefined,
    note: b.note,
  }));

// A wallet that wasn't read keeps its last known rows, so net worth doesn't drop because one
// endpoint blinked; rows the fetch did return for it are dropped, since the carried ones cover
// the whole wallet. A wallet the fetch wasn't asked to read (`kept`) is carried the same way.
const carryUnread = (account: AccountSafe, outcome: OkOutcome) =>
  Effect.gen(function* () {
    const unread = outcome.unread ?? [];
    const kept = outcome.kept ?? [];
    if (unread.length === 0 && kept.length === 0)
      return { outcome, carried: [], unread: undefined };
    const keys = new Set([...unread, ...kept].map((u) => u.wallet));
    const previous = yield* bestEffort(
      (yield* SnapshotStore).latest(account.id),
      undefined,
      "reading the last snapshot failed; unread wallets carry nothing",
    );
    const carried = (previous?.balances ?? []).filter((b) => keys.has(walletOf(b)));
    const results: UnreadWalletResult[] = unread.map((u) => {
      const retryAfterMs = retryAfterOf(u.error);
      return {
        name: u.name,
        wallet: u.wallet,
        ...(previous && carried.some((b) => walletOf(b) === u.wallet)
          ? { since: previous.takenAt }
          : {}),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        failure: failureOf(u.error),
      };
    });
    yield* Effect.logWarning("wallets not read; last known rows carried").pipe(
      Effect.annotateLogs({ wallets: [...keys], carried: carried.length }),
    );
    return {
      outcome: { ...outcome, balances: outcome.balances.filter((b) => !keys.has(walletOf(b))) },
      carried,
      unread: results,
    };
  });

const finish = (account: AccountSafe, fetched: OkOutcome) =>
  Effect.gen(function* () {
    const oracle = yield* TokenOracle;
    const snapshotStore = yield* SnapshotStore;
    const { outcome, carried, unread } = yield* carryUnread(account, fetched);
    // Recognition runs once per round; its answer feeds both revaluation and the snapshot.
    const idByRef = yield* bestEffort(
      oracle.mint(outcome.balances),
      new Map<string, string>() as ReadonlyMap<string, string>,
      "mint failed; writing snapshot without token_id",
    );
    // null = not revalued (not injected, or failed).
    const revalued = yield* bestEffort<Balance[] | null>(
      oracle.revalue(account.connectorId, outcome.balances, idByRef),
      null,
      "revalue failed; keeping provider values",
    );
    const balances = revalued ?? outcome.balances;
    const rows = [...toSnapshotRows(balances, account.connectorId, idByRef), ...carried];
    // Recompute totalUsd only after a real revaluation or a carry; the provider's total need not
    // equal the row sum.
    const totalUsd =
      revalued || unread ? rows.reduce((sum, b) => sum + b.usdValue, 0) : outcome.totalUsd;
    const takenAt = yield* Clock.currentTimeMillis;
    const snapshotId = yield* snapshotStore.write(account.id, {
      takenAt,
      totalUsd,
      note: outcome.note,
      balances: rows,
    });
    yield* Effect.logInfo("account synced").pipe(
      Effect.annotateLogs({ totalUsd, balances: balances.length }),
    );
    const missed = (fetched.missed ?? []).map(
      (m): UnreadWalletResult => ({ name: m.name, wallet: m.wallet, failure: failureOf(m.error) }),
    );
    return {
      accountId: account.id,
      ok: true,
      snapshotId,
      totalUsd,
      ...(unread && unread.length > 0 ? { unread } : {}),
      ...(missed.length > 0 ? { missed } : {}),
    } satisfies AccountSyncResult;
  });

const failedResult = (
  accountId: string,
  err: Parameters<typeof failureOf>[0] | SyncDepError,
): AccountSyncResult => {
  if (err._tag === "SyncDepError") return { accountId, ok: false, failure: { tier: "internal" } };
  const retryAfterMs = retryAfterOf(err);
  return {
    accountId,
    ok: false,
    failure: failureOf(err),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
};

// `userId` is for log annotation only.
export const syncAccount = (
  userId: string,
  account: AccountSafe,
  rawCreds: string | null, // prefetched per user in syncUser
): Effect.Effect<AccountSyncResult, never, SyncServices> =>
  Effect.gen(function* () {
    const stored = yield* Effect.try({
      try: (): Record<string, string> => (rawCreds ? JSON.parse(rawCreds) : {}),
      catch: (e) => depError("readCreds", e),
    });
    const outcome = yield* fetchBalancesWithRetry(account, stored);
    // Missing credentials: skipped, neither a failure nor an error-channel value.
    if (outcome.status === "needs-credentials") {
      yield* Effect.logWarning("account sync skipped: needs credentials");
      return {
        accountId: account.id,
        ok: false,
        skipped: true,
        skipReason: "missing-credentials",
      } satisfies AccountSyncResult;
    }
    return yield* finish(account, outcome);
  }).pipe(
    Effect.catch((err) =>
      Effect.logError("account sync failed").pipe(
        Effect.annotateLogs({
          reason: err._tag,
          error: err.message,
        }),
        // The message (with the upstream's path) stays in this log line; the result carries only facts.
        Effect.as(failedResult(account.id, err)),
      ),
    ),
    // Annotated once for the whole account, retry warnings included; cron has no request context, so userId is explicit. Never log creds or addresses.
    Effect.annotateLogs({
      userId,
      accountId: account.id,
      connectorId: account.connectorId,
    }),
  );
