import { Effect, Stream } from "effect";
import { syncAccount } from "./account";
import { SYNC_CONCURRENCY } from "./constants";
import type { SyncDepError } from "./errors";
import { AccountStore, type SyncServices } from "./services";
import type { AccountSyncResult } from "./types";

// `unordered: true`: emit as each account finishes so progress doesn't stall behind slow accounts; callers must match by accountId, not index.
// The listed accounts are the round: the caller narrows `AccountStore.list` to the ones it wants synced.
//
// A failure listing accounts or creds means the user's round can't start, so it propagates instead of becoming ok:false.
export const syncUserStream = (
  userId: string,
): Stream.Stream<AccountSyncResult, SyncDepError, SyncServices> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const store = yield* AccountStore;
      // The two reads are independent: run concurrently.
      const [accounts, rawList] = yield* Effect.all([store.list(), store.rawCreds()], {
        concurrency: 2,
      });
      const credsById = new Map(rawList.map((r) => [r.id, r.creds]));
      // Bounded concurrency. Keep the whole chain in one Effect/Stream: runPromise in between would cut context and the fake clock couldn't drive backoff.
      return Stream.fromIterable(accounts).pipe(
        Stream.mapEffect(
          (account) => syncAccount(userId, account, credsById.get(account.id) ?? null),
          { concurrency: SYNC_CONCURRENCY, unordered: true },
        ),
      );
    }),
  );
