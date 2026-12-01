import { Duration, Effect, Fiber } from "effect";
import type { AssistantHost } from "@/lib/server/assistant/host";

// The process's one assistant host and the fibers that run it: the ticker, and the wakes a server
// function asks for. The host keeps every owner's bot (each with its own lock), so server functions
// and the ticker must share it.

let current: AssistantHost | undefined;
let ticking: Fiber.Fiber<never> | undefined;
const waking = new Set<Fiber.Fiber<void>>();

export const assistantHost = (): AssistantHost => {
  if (!current) throw new Error("assistant: not started yet");
  return current;
};

/** Adopts a host without ticking it; tests hand in one built on a scripted brain this way. */
export const attachAssistant = (host: AssistantHost): void => {
  current = host;
};

/** Ticks `host` every `everyMs` until `stopAssistant`. */
export const startAssistant = (host: AssistantHost, everyMs: number): void => {
  attachAssistant(host);
  ticking ??= Effect.runFork(host.run(Duration.millis(everyMs)));
};

/**
 * Runs what is due for `owner` now, in the background. Only while the host ticks: a host that is
 * attached but not started (tests stepping it by hand, a process shutting down) is left alone.
 */
export const wakeAssistant = (owner: string): void => {
  if (!current || !ticking) return;
  const fiber = Effect.runFork(current.wake(owner));
  waking.add(fiber);
  fiber.addObserver(() => waking.delete(fiber));
};

/**
 * Interrupts the ticker and any wake, and waits for them. A brain call in flight is cut: its event
 * stays claimed, so the next start counts it as a spent attempt.
 */
export const stopAssistant = async (): Promise<void> => {
  const fibers = [...(ticking ? [ticking] : []), ...waking];
  ticking = undefined;
  waking.clear();
  await Effect.runPromise(Fiber.interruptAll(fibers));
};
