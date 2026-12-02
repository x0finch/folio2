import { Context, Effect } from "effect";
import { type Drizzle, handleOf, type PgConnection } from "./connect";

// The only Promise-to-Effect bridge: one place to add spans or slow-query logging.
// `query` runs one drizzle builder (read or single write); `transaction` runs several statements atomically.
// Error channel is `never`: a database outage or a violated constraint is a defect that surfaces as a 500, nothing handles it.
export const connectTo = (db: Drizzle) => {
  return {
    // Span lives here; `database.ts` `bindPerCall` adds the op-level name (e.g. `accounts.create`).
    //
    // `withSpan` + `captureStackTrace: false`, not `Effect.fn`: Effect.fn captures a call-site Error per call.
    query: <A>(build: (d: Drizzle) => PromiseLike<A>): Effect.Effect<A> =>
      Effect.promise(() => build(db)).pipe(
        Effect.withSpan("db.query", undefined, { captureStackTrace: false }),
      ),

    // All statements must go through `tx`: one issued on the outer handle would commit on its own.
    // `signal` aborts when the calling fiber is interrupted.
    transaction: <A>(run: (tx: Drizzle, signal: AbortSignal) => Promise<A>): Effect.Effect<A> =>
      Effect.promise((signal) => db.transaction((tx) => run(tx, signal))).pipe(
        Effect.withSpan("db.transaction", undefined, { captureStackTrace: false }),
      ),
  };
};

/** Statements on an open transaction; an op's own `transaction` joins it rather than opening a savepoint. */
export const joinTransaction = (tx: Drizzle): DbClient["Service"] => ({
  query: connectTo(tx).query,
  transaction: (run) => Effect.promise((signal) => run(tx, signal)),
});

export class DbClient extends Context.Service<DbClient, ReturnType<typeof connectTo>>()(
  "db/DbClient",
) {}

export const provideDbClient =
  (connection: PgConnection) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, DbClient>> =>
    Effect.provideServiceEffect(
      self,
      DbClient,
      Effect.sync(() => DbClient.of(connectTo(handleOf(connection)))),
    );

// Postgres caps a statement at 65,535 bind parameters. Lists here are bounded by one user's data but not by a constant, so they are cut well below the cap; shapes binding several parameters per item pass their own `size`.
const IN_CHUNK = 10_000;

export function chunk<T>(arr: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
