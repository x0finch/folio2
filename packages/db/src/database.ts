import { sql } from "drizzle-orm";
import { Context, Effect, Exit, Layer } from "effect";
import { DbClient, joinTransaction } from "./client";
import { CurrentUser } from "./current-user";
import { makeAccessTokenStore, makeGlobalAccessTokenStore } from "./domains/access-tokens";
import { makeAccountStore, makeGlobalAccountStore } from "./domains/accounts";
import { makeAssistantStore, makeGlobalAssistantStore } from "./domains/assistant";
import { makeUserCacheStore } from "./domains/cache";
import { makeDataVersionStore } from "./domains/data-version";
import { makeGlobalRefIndexStore } from "./domains/global-ref-index";
import { makeJobStore, makeScheduleStore } from "./domains/jobs";
import { makeManualStore } from "./domains/manual";
import { makePortfolioStore } from "./domains/portfolios";
import { makeSettingsStore } from "./domains/settings";
import { makeSnapshotStore } from "./domains/snapshots";
import { makeSyncRoundStore } from "./domains/sync-rounds";
import { makeTabPinStore } from "./domains/tab-pins";
import { makeTagStore } from "./domains/tags";
import { makeUserTokenPriceStore } from "./domains/token-prices";
import { makeUserTokenStore } from "./domains/tokens";
import { makeTransferStore } from "./domains/transfer";

/** The per-request pair: who (`CurrentUser`) and the connection (`DbClient`), supplied only by the assembly point via the provide* combinators. */
export type DbRequest = CurrentUser | DbClient;

type EffectMethod = (...args: never[]) => Effect.Effect<unknown, unknown, unknown>;
type Methods = Record<string, EffectMethod>;

type PerCall<S, R> = {
  [K in keyof S]: S[K] extends (...args: infer P) => Effect.Effect<infer A, infer E, infer R0>
    ? (...args: P) => Effect.Effect<A, E, R0 | R>
    : never;
};

/**
 * The only place that reads `CurrentUser` / `DbClient`. Each ticket method binds both at call time from the fiber context,
 * so the ticket itself is request-free and built once per process. Binding is a few closures, so no caching.
 * Method names come from binding a placeholder once; domain functions must not touch the connection at top level.
 * Spans: key + method gives `accounts.create`, with `captureStackTrace: false` because the call site is always this line.
 */
const bindPerCall =
  <Args extends readonly unknown[], R>(read: Effect.Effect<Args, never, R>, placeholder: Args) =>
  <D extends Record<string, (...args: Args) => Methods>>(
    domains: D,
  ): { [K in keyof D]: PerCall<ReturnType<D[K]>, R> } =>
    Object.fromEntries(
      Object.entries(domains).map(([domain, bind]) => [
        domain,
        Object.fromEntries(
          Object.keys(bind(...placeholder)).map((method) => [
            method,
            (...args: never[]) =>
              Effect.flatMap(read, (ctx) => bind(...ctx)[method](...args)).pipe(
                Effect.withSpan(`${domain}.${method}`, undefined, { captureStackTrace: false }),
              ),
          ]),
        ),
      ]),
    ) as { [K in keyof D]: PerCall<ReturnType<D[K]>, R> };

const unbound = DbClient.of({
  query: () => Effect.die(new Error("db: an op ran against the placeholder client")),
  transaction: () => Effect.die(new Error("db: an op ran against the placeholder client")),
});

// Several ops assume a user's writes don't interleave (one snapshot per account per hour; "clear the default, then set it"). Under READ COMMITTED two transactions would, so a user's transactions queue on an advisory lock, released at commit or rollback.
const oneAtATimePerUser = (client: DbClient["Service"], userId: string): DbClient["Service"] => ({
  query: client.query,
  transaction: (run) =>
    client.transaction(async (tx, signal) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
      return run(tx, signal);
    }),
});

/**
 * Runs `work` as one transaction under the user's lock: every op it calls joins it, so a failure, a
 * defect or an interruption anywhere in it leaves nothing written. Only for a write that spans ops of
 * several domains and must land whole (an import); `work` must not pause between statements, or the
 * server's idle-in-transaction timeout ends it.
 */
export const inOneTransaction = <A, E, R>(
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | DbRequest> =>
  Effect.gen(function* () {
    const ctx = yield* Effect.context<R | DbRequest>();
    const client = oneAtATimePerUser(Context.get(ctx, DbClient), Context.get(ctx, CurrentUser));
    let stopped: Exit.Exit<A, E> | undefined;
    return yield* client
      .transaction(async (tx, signal) => {
        const exit = await Effect.runPromiseExitWith(
          Context.add(ctx, DbClient, joinTransaction(tx)),
        )(work, { signal });
        if (Exit.isSuccess(exit)) return exit.value;
        stopped = exit;
        // Any rejection rolls the transaction back; the exit above is what the caller sees.
        throw new Error("db: rolled back");
      })
      .pipe(Effect.catchDefect((defect) => stopped ?? Effect.die(defect)));
  });

const perUser = bindPerCall(
  Effect.map(Effect.context<DbRequest>(), (ctx) => {
    const userId = Context.get(ctx, CurrentUser);
    return [oneAtATimePerUser(Context.get(ctx, DbClient), userId), userId] as const;
  }),
  [unbound, ""] as const,
);

// No `CurrentUser` in `R`: only the connection is taken.
const ownerless = bindPerCall(
  Effect.map(DbClient, (client) => [client] as const),
  [unbound] as const,
);

const databaseOps = () =>
  perUser({
    accessTokens: makeAccessTokenStore,
    accounts: makeAccountStore,
    // The assistant's store, settings and model keys (sealed by the app; db never sees a plain key).
    assistant: makeAssistantStore,
    // Read-only; the triggers bump it (see `domains/data-version.ts`).
    dataVersion: makeDataVersionStore,
    manual: makeManualStore,
    portfolios: makePortfolioStore,
    settings: makeSettingsStore,
    snapshots: makeSnapshotStore,
    // Lives on `user_cache` but isn't a KV use: its writes are single statements conditional on the round id, which `put(key, value)` can't express.
    syncRounds: makeSyncRoundStore,
    tabPins: makeTabPinStore,
    tags: makeTagStore,
    transfer: makeTransferStore,
    // Per-user KV cache: a storage slice, not a domain, used directly by the app (DeFi protocol graph) with no upstream.
    cache: makeUserCacheStore,
  });

export class Database extends Context.Service<Database>()("db/Database", {
  make: Effect.sync(databaseOps),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

// `R` has `DbClient` but no `CurrentUser`: this ticket can't reach user data.
const globalOps = () =>
  ownerless({
    refIndex: makeGlobalRefIndexStore,
    accounts: makeGlobalAccountStore,
    jobs: makeJobStore,
    schedules: makeScheduleStore,
    assistant: makeGlobalAssistantStore,
    accessTokens: makeGlobalAccessTokenStore,
  });

export class GlobalDatabase extends Context.Service<GlobalDatabase>()("db/GlobalDatabase", {
  make: Effect.sync(globalOps),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

// Not part of `Database`: tokens / tokenPrices there would let any handler edit token and price rows, bypassing mint and SWR orchestration.
//
// `namer` is a parameter, not yielded from a service, so db never consumes an oracle service and stays vendor-free.
//
// `cache` also exists on `Database`; the store is stateless, so both read and write the same table.
const oracleOps = (namer: string) =>
  perUser({
    tokens: makeUserTokenStore(namer),
    tokenPrices: makeUserTokenPriceStore(namer),
    cache: makeUserCacheStore,
  });

export class DatabaseForOracle extends Context.Service<
  DatabaseForOracle,
  ReturnType<typeof oracleOps>
>()("db/DatabaseForOracle") {
  static readonly layer = (namer: string) => Layer.sync(this, () => oracleOps(namer));
}

export type TokenStore = DatabaseForOracle["Service"]["tokens"];
export type TokenPriceStore = DatabaseForOracle["Service"]["tokenPrices"];
export type CacheStore = DatabaseForOracle["Service"]["cache"];
export type GlobalRefIndexStore = GlobalDatabase["Service"]["refIndex"];
