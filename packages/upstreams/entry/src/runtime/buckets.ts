import type { Note } from "@folio/connectors-basic";
import {
  isRetryable,
  type KeptWallet,
  type UnreadWallet,
  type UpstreamError,
} from "@folio/upstream-basic";
import { FetchMemo, FetchOnly } from "@folio/upstream-basic/ports";
import { Effect, Option, Result } from "effect";

// Verdict for CEX accounts fetched as several isolated buckets:
// - everything failed → fail, so an empty snapshot never wipes the account; a rate limit is
//   preferred among the errors, since its Retry-After is what sync's backoff reads.
// - some failed → degrade: keep what succeeded. A transient failure (rate limit / timeout / 5xx)
//   leaves its wallet unread, and sync carries that wallet's last known rows over; a permanent one
//   (missing permission / changed shape) is only named in a note.
export const bestEffortVerdict = <
  T extends { readonly result: Result.Result<A, UpstreamError> },
  A,
>(
  outcomes: readonly T[],
): Result.Result<readonly T[], UpstreamError> => {
  const failed = outcomes.filter((o) => Result.isFailure(o.result));
  if (outcomes.length === 0 || failed.length < outcomes.length) return Result.succeed(failed);
  const errors = failed.flatMap((o) => (Result.isFailure(o.result) ? [o.result.failure] : []));
  const preferred =
    errors.find((e) => e._tag === "UpstreamRateLimitError") ??
    errors.find(isRetryable) ??
    errors[0];
  return Result.fail(preferred);
};

export interface FailedBucket {
  readonly name: string;
  readonly wallet: string;
  readonly auth: boolean; // a missing permission, as opposed to a changed response shape
  readonly transient: boolean; // its wallet's last known rows are carried over
}

// biome-ignore lint/suspicious/noExplicitAny: buckets may need any services; the result keeps them
type Buckets = Readonly<Record<string, Effect.Effect<unknown, UpstreamError, any>>>;

export interface FetchedBuckets<B extends Buckets> {
  // Failed buckets are absent here and named in `failed`.
  readonly ok: { readonly [K in keyof B]?: Effect.Success<B[K]> };
  readonly failed: readonly FailedBucket[];
  // The wallets of transiently failed buckets, for the caller's `unread`.
  readonly unread: readonly UnreadWallet[];
  // The wallets of permanently failed buckets, for the caller's `missed`.
  readonly missed: readonly UnreadWallet[];
  // Buckets not asked for (`FetchOnly`), for the caller's `kept`.
  readonly kept: readonly KeptWallet[];
}

// A read that succeeded earlier in the same fetch (an earlier try of sync's retry) is not sent again.
export const remember = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.serviceOption(FetchMemo), (memo) => {
    if (Option.isNone(memo)) return effect;
    const store = memo.value;
    if (store.has(key)) return Effect.succeed(store.get(key) as A);
    return Effect.tap(effect, (value) => Effect.sync(() => store.set(key, value)));
  });

// Runs an account's buckets concurrently, keyed by the name a failure note shows, and applies
// `bestEffortVerdict`. `wallets` maps each bucket to the `walletOf` key of the rows it yields.
// Under `FetchOnly` only the buckets of the asked wallets run (all of a wallet's buckets, since its
// rows are kept or replaced whole); if it names none of them, everything runs.
export const fetchBuckets = <const B extends Buckets>(
  buckets: B,
  wallets: { readonly [K in keyof B]: string },
): Effect.Effect<FetchedBuckets<B>, UpstreamError, Effect.Services<B[keyof B]>> =>
  Effect.flatMap(Effect.serviceOption(FetchOnly), (only) => {
    const walletOf = (name: string) => wallets[name as keyof B];
    const entries = Object.entries(buckets) as [string, B[keyof B]][];
    const asked = entries.filter(([name]) => Option.isSome(only) && only.value.has(walletOf(name)));
    const run = asked.length > 0 ? asked : entries;
    const kept = entries
      .filter((entry) => !run.includes(entry))
      .map(([name]) => ({ wallet: walletOf(name), name }));
    return runBuckets(run, kept, walletOf);
  });

const runBuckets = <B extends Buckets>(
  run: readonly (readonly [string, B[keyof B]])[],
  kept: readonly KeptWallet[],
  walletOf: (name: string) => string,
): Effect.Effect<FetchedBuckets<B>, UpstreamError, Effect.Services<B[keyof B]>> =>
  Effect.all(
    run.map(([name, bucket]) =>
      Effect.result(remember(name, bucket)).pipe(Effect.map((result) => ({ name, result }))),
    ),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.flatMap((outcomes) =>
      // Kept wallets still stand, so even every asked bucket failing leaves a partial account.
      Effect.fromResult(
        kept.length > 0
          ? Result.succeed(outcomes.filter((o) => Result.isFailure(o.result)))
          : bestEffortVerdict(outcomes),
      ).pipe(
        Effect.map((failed) => {
          const errorOf = (o: (typeof failed)[number]) =>
            Result.isFailure(o.result) ? o.result.failure : undefined;
          return {
            ok: Object.fromEntries(
              outcomes.flatMap((o) =>
                Result.isSuccess(o.result) ? [[o.name, o.result.success]] : [],
              ),
            ) as FetchedBuckets<B>["ok"],
            failed: failed.map((o) => {
              const error = errorOf(o);
              return {
                name: o.name,
                wallet: walletOf(o.name),
                auth: error?._tag === "UpstreamAuthError",
                transient: error !== undefined && isRetryable(error),
              };
            }),
            unread: failed.flatMap((o) => {
              const error = errorOf(o);
              return error !== undefined && isRetryable(error)
                ? [{ wallet: walletOf(o.name), name: o.name, error }]
                : [];
            }),
            missed: failed.flatMap((o) => {
              const error = errorOf(o);
              return error !== undefined && !isRetryable(error)
                ? [{ wallet: walletOf(o.name), name: o.name, error }]
                : [];
            }),
            kept,
          };
        }),
      ),
    ),
  );

const TAIL = {
  transient: "showing the last balances read",
  auth: "check the API key's permissions",
  other: "couldn't be read this round",
} as const;

// Names every failed bucket, grouped by what it means for the user.
export const failedBucketsNote = (
  title: string,
  failed: readonly FailedBucket[],
): Note | undefined => {
  if (failed.length === 0) return undefined;
  // A transient failure carries its whole wallet over, so every bucket of that wallet shows its last balances.
  const carried = new Set(failed.filter((f) => f.transient).map((f) => f.wallet));
  const reasonOf = (f: FailedBucket): keyof typeof TAIL =>
    carried.has(f.wallet) ? "transient" : f.auth ? "auth" : "other";
  const parts = (Object.keys(TAIL) as (keyof typeof TAIL)[]).flatMap((reason) => {
    const names = failed.filter((f) => reasonOf(f) === reason).map((f) => f.name);
    return names.length > 0 ? [`${names.join(" / ")} — ${TAIL[reason]}`] : [];
  });
  return {
    title,
    icon: "warning",
    content: parts.join("; "),
    failedWallets: failed.map((f) => ({ wallet: f.wallet, name: f.name, reason: reasonOf(f) })),
  };
};
