import type { BotHost } from "@folio/bot";
import { Duration, Effect, Fiber } from "effect";

// The process's one assistant host and the fiber that ticks it. The host keeps every owner's bot
// (each with its own lock), so server functions and the ticker must share it.

let current: BotHost | undefined;
let ticking: Fiber.Fiber<never> | undefined;

export const assistantHost = (): BotHost => {
  if (!current) throw new Error("assistant: not started yet");
  return current;
};

/** Adopts a host without ticking it; tests hand in one built on a scripted brain this way. */
export const attachAssistant = (host: BotHost): void => {
  current = host;
};

/** Ticks `host` every `everyMs` until `stopAssistant`. */
export const startAssistant = (host: BotHost, everyMs: number): void => {
  attachAssistant(host);
  ticking ??= Effect.runFork(host.run(Duration.millis(everyMs)));
};

/**
 * Interrupts the ticker and waits for it. A brain call in flight is cut: its event stays claimed, so
 * the next start counts it as a spent attempt.
 */
export const stopAssistant = async (): Promise<void> => {
  const fiber = ticking;
  ticking = undefined;
  if (fiber) await Effect.runPromise(Fiber.interrupt(fiber));
};
