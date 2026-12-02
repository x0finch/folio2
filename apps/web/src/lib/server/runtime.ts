import type { Bot, StoreError } from "@folio/bot";
import {
  type CurrentUser,
  Database,
  type DbClient,
  type DbRequest,
  type GlobalDatabase,
  provideCurrentUser,
  provideDbClient,
} from "@folio/db";
import type { OracleServices } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime } from "effect";
import type { JsonResponse } from "@/lib/core/json-response";
import { ConnectorRegistry } from "./connectors/registry";
import { logCategory, logTapeLogger } from "./effect-log";
import { type AppError, toClientError, toError, withPrettyCause } from "./errors";
import { bodyOf, type Enqueued, enqueue } from "./jobs/queue";
import { oracleServices } from "./oracle";
import { assistantHost, wakeAssistant } from "./platform/assistant";
import { databaseConnection } from "./platform/database";
import { withSpanTree } from "./tracing";

/** Adds an info log with handler name and wall-clock duration: the request path alone doesn't say which server fn ran. */
const withServerFnTiming =
  <A, E extends AppError>(handler: string) =>
  (effect: Effect.Effect<A, E, UserServices>): Effect.Effect<A, E, UserServices> =>
    // Both `Effect.suspend`s are required: pipe/ensuring arguments are evaluated at build time, so
    // without them both `performance.now()` calls fire together and durationMs is always ~0.
    Effect.suspend(() => {
      const startedAt = performance.now();
      return effect.pipe(
        Effect.annotateLogs({ handler }),
        Effect.ensuring(
          Effect.suspend(() =>
            Effect.logInfo("server fn").pipe(
              logCategory("server-fn"),
              Effect.annotateLogs({
                handler,
                durationMs: Number((performance.now() - startedAt).toFixed(1)),
              }),
            ),
          ),
        ),
      );
    });

/** Everything the server runs with that holds no user, connection or other I/O handle. */
type AppServices = Database | GlobalDatabase | OracleServices | ConnectorRegistry;

// Built once per process on first use, so importing this file reads no configuration. Never
// disposed: the graph holds only closures; connections and the user are supplied per run.
const appRuntime = ManagedRuntime.make(
  Layer.suspend(() =>
    Layer.mergeAll(Database.layer, oracleServices(), ConnectorRegistry.layer, logTapeLogger),
  ),
);

const withApp = <A, E>(effect: Effect.Effect<A, E, AppServices>): Effect.Effect<A, E> =>
  Effect.flatMap(appRuntime.contextEffect, (context) => Effect.provide(effect, context));

/**
 * Rejects with the squashed error, which keeps only the outermost message; the full `Cause.pretty`
 * (handler names, call chain) rides along for `prettyCauseOf`.
 */
const run = <A, E>(effect: Effect.Effect<A, E, AppServices>, signal?: AbortSignal): Promise<A> =>
  appRuntime.runPromiseExit(effect, { signal }).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw withPrettyCause(Cause.squash(exit.cause), Cause.pretty(exit.cause));
  });

const clientLog = getLogger(["folio", "web", "runtime"]);

/**
 * `run` for results that reach a browser: rejects only with `toClientError`'s bare error. Anything
 * internal is logged here with its full cause under a short `ref`, which the client message repeats.
 */
const runForClient = <A, E>(effect: Effect.Effect<A, E, AppServices>): Promise<A> =>
  appRuntime.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const ref = crypto.randomUUID().slice(0, 8);
    const pretty = `[ref ${ref}] ${Cause.pretty(exit.cause)}`;
    const { error, internal } = toClientError(exit.cause, ref);
    if (internal) clientLog.error("internal error", { ref, cause: pretty });
    throw withPrettyCause(error, pretty);
  });

/**
 * Everything a handler's `R` may use. Oracle token/price rows are deliberately absent so no handler
 * can bypass the oracle to write them (`user-services-surface.test.ts` pins this).
 */
export type UserServices =
  | Database
  | OracleServices
  | ConnectorRegistry
  | DbRequest
  | UserJobs
  | UserAssistant;

/**
 * Lets a handler enqueue jobs for the current user without seeing the userId. The Tag stays in this
 * file, like `CurrentUser`, so nobody can enqueue messages on behalf of an arbitrary user.
 */
class UserJobs extends Context.Service<
  UserJobs,
  {
    readonly enqueue: (build: (userId: string) => readonly Enqueued[]) => Effect.Effect<void>;
    /** Stored bodies, for a database op that inserts them inside its own transaction. */
    readonly bodies: (build: (userId: string) => readonly Enqueued[]) => readonly string[];
  }
>()("web/UserJobs") {}

export type { UserJobs };

/**
 * The current user's assistant, from the process's host. Like `UserJobs`, the Tag stays here so a
 * handler reaches its own user's bot and nobody else's.
 */
class UserAssistant extends Context.Service<
  UserAssistant,
  {
    readonly bot: Effect.Effect<Bot, StoreError>;
    /** Runs what is now due for this user in the background, instead of on the next tick. */
    readonly wake: Effect.Effect<void>;
  }
>()("web/UserAssistant") {}

export type { UserAssistant };

export const currentAssistant: Effect.Effect<Bot, StoreError, UserAssistant> = Effect.flatMap(
  UserAssistant,
  (assistant) => assistant.bot,
);

/** Asks the host to run the current user's assistant now rather than on its next tick. */
export const wakeCurrentAssistant: Effect.Effect<void, never, UserAssistant> = Effect.flatMap(
  UserAssistant,
  (assistant) => assistant.wake,
);

export const enqueueForUser = (
  build: (userId: string) => readonly Enqueued[],
): Effect.Effect<void, never, UserJobs> => Effect.flatMap(UserJobs, (jobs) => jobs.enqueue(build));

export const jobBodiesForUser = (
  build: (userId: string) => readonly Enqueued[],
): Effect.Effect<readonly string[], never, UserJobs> =>
  Effect.map(UserJobs, (jobs) => jobs.bodies(build));

// The connection is looked up when the effect runs: module-level effects (a schedule's user listing) are
// built before the database is open.
const withDatabase = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Exclude<R, DbClient>> =>
  Effect.suspend(() => provideDbClient(databaseConnection())(effect));

/**
 * Gives the effect its user and exactly one `DbClient`: every op inside shares that handle.
 * This is the only place the app provides a user.
 */
const asUser =
  (userId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(UserJobs, {
        enqueue: (build) => enqueue(build(userId)),
        bodies: (build) => build(userId).map(bodyOf),
      }),
      Effect.provideService(UserAssistant, {
        bot: Effect.suspend(() => assistantHost().bot(userId)),
        wake: Effect.sync(() => wakeAssistant(userId)),
      }),
      provideCurrentUser(userId),
      withDatabase,
    );

// Annotations wrap outside `asUser` so logs from the injection step carry the userId.
const inRequest = <A, E, R extends UserServices>(
  userId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E,
  Exclude<Exclude<Exclude<Exclude<R, UserJobs>, UserAssistant>, CurrentUser>, DbClient>
> => effect.pipe(asUser(userId), Effect.annotateLogs({ userId }), Effect.annotateSpans({ userId }));

/**
 * An assembled-but-unrun effect, for schedules, jobs and the assistant to compose and run at their own
 * edge. Its errors stay on the server, so any `Error` may pass.
 */
export const forUser = <A, E extends Error>(
  userId: string,
  effect: Effect.Effect<A, E, UserServices>,
): Effect.Effect<A, Error> => withApp(inRequest(userId, effect).pipe(Effect.mapError(toError)));

/** Launch point for routes and tests; server fns go through `runEffect`. Routes authenticate with `resolveAuth` instead of the middleware. */
export const runForUser = <A, E extends AppError>(
  userId: string,
  effect: Effect.Effect<A, E, UserServices>,
): Promise<A> =>
  // The span tree is installed here, not in `forUser`: a schedule composes N users into one effect and installs it when it runs.
  runForClient(withSpanTree(inRequest(userId, effect)));

/**
 * Launch point for server fns: the handler only describes, this decides user, assembly, error mapping
 * and Promise conversion. The `handler` log annotation comes from the function name, which
 * `serverFn("name")` sets from a string constant that minification can't rename.
 */
export const runEffect =
  <D, A, E extends AppError>(handler: (data: D) => Effect.Effect<A, E, UserServices>) =>
  // Declares only `userId`: the rest of the injected `AuthContext` should stay out of handlers' reach.
  ({ data, context }: { data: D; context: { userId: string } }): Promise<A> => {
    const name = handler.name || "anonymous";
    // The type only holds when `requireAuth` ran; without it every op would run for no user.
    const userId: unknown = context?.userId;
    if (typeof userId !== "string" || userId === "") {
      return Promise.reject(new Error(`${name}: no authenticated user; is requireAuth missing?`));
    }
    const effect = withServerFnTiming<A, E>(name)(handler(data));
    return runForUser(userId, effect);
  };

/** `runEffect` variant for pure-JSON reads: skips seroval and writes the Response with native `JSON.stringify`. */
export const runEffectJson =
  <D, A, E extends AppError>(handler: (data: D) => Effect.Effect<A, E, UserServices>) =>
  async (ctx: { data: D; context: { userId: string } }): Promise<JsonResponse<A>> => {
    const value = await runEffect(handler)(ctx);
    return new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    }) as JsonResponse<A>;
  };

/** System-level work without a user (a schedule enumerating users); `R` has no `CurrentUser`. */
export const withGlobalDb = <A, E>(
  effect: Effect.Effect<A, E, GlobalDatabase | DbClient>,
): Effect.Effect<A, E> => withApp(withDatabase(effect));

/** Runs an already-assembled effect (schedules, jobs). Aborting `signal` interrupts the run, which then rejects. */
export const runBackground = <A>(
  effect: Effect.Effect<A, Error>,
  signal?: AbortSignal,
): Promise<A> =>
  // A scheduled run or a job is one trip, so the span tree covers the whole run (debug only).
  run(withSpanTree(effect), signal);
