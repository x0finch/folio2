import { type Bot, KERNEL_NAMESPACE, STATE_KEY, type StoreError } from "@folio/bot";
import { Database, type DbRequest, InvalidInput } from "@folio/db";
import { Effect } from "effect";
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
