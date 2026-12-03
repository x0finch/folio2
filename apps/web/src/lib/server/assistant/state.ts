import { type Bot, type InboxFull, KERNEL_NAMESPACE, STATE_KEY, type StoreError } from "@folio/bot";
import { Database, type DbRequest, InvalidInput } from "@folio/db";
import { Effect, Predicate } from "effect";
import { currentAssistant, type UserAssistant } from "@/lib/server/runtime";
import { type KernelState, OWNER_PAUSE_REASON, parseKernelState, readinessOf } from "./readiness";

// What the handlers share: the owner's assistant as stored, and the two moves that depend on it.

export const readAssistant = Effect.gen(function* () {
  const store = (yield* Database).assistant;
  const [settings, keys, state] = yield* Effect.all([
    store.settings(),
    store.keys(),
    store.doc(KERNEL_NAMESPACE, STATE_KEY),
  ]);
  const kernel: KernelState = parseKernelState(state?.body);
  const readiness = readinessOf(
    keys.map((key) => key.provider),
    settings.defaultModel,
  );
  return { settings, keys, kernel, readiness };
});

/** Whether a run holds an event now: the kernel claims an event for as long as its run lasts. */
export const isWorking = Effect.map(
  Effect.flatMap(Database, (db) => db.assistant.events({ status: "pending" })),
  (pending) => pending.some((event) => event.claimedAt !== undefined),
);

/**
 * The owner's bot, for an assistant that may run. Asking the host for a bot creates it, and a
 * created bot is ticked, so a dormant assistant is never asked for one.
 */
export const readyAssistant: Effect.Effect<
  Bot,
  InvalidInput | StoreError,
  Database | DbRequest | UserAssistant
> = Effect.gen(function* () {
  const { readiness } = yield* readAssistant;
  if (readiness.state !== "ready")
    return yield* new InvalidInput({ what: "assistant", why: readiness.fix ?? readiness.state });
  return yield* currentAssistant;
});

/**
 * After a key or the default changed: a pause the kernel took because model access failed is
 * lifted once the assistant can run again. A pause the owner asked for stays.
 */
export const resumeIfStalled: Effect.Effect<
  void,
  StoreError,
  Database | DbRequest | UserAssistant
> = Effect.gen(function* () {
  const { kernel, readiness } = yield* readAssistant;
  if (readiness.state !== "ready" || !kernel.paused || kernel.reason === OWNER_PAUSE_REASON) return;
  const bot = yield* currentAssistant;
  yield* bot.resume;
});

/**
 * For a handler's pipe: the kernel's failures in the terms a page can show. A store failure's
 * detail is database text, so it is a defect; a full inbox is the owner's to wait out.
 */
export const asHandlerFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, StoreError | InboxFull> | InvalidInput, R> =>
  Effect.catch(
    effect,
    (error): Effect.Effect<never, Exclude<E, StoreError | InboxFull> | InvalidInput> => {
      if (Predicate.isTagged(error, "bot/StoreError")) return Effect.die(error);
      if (Predicate.isTagged(error, "bot/InboxFull")) {
        return Effect.fail(
          new InvalidInput({ what: "message", why: "too many are waiting; try again shortly" }),
        );
      }
      return Effect.fail(error as Exclude<E, StoreError | InboxFull>);
    },
  );
