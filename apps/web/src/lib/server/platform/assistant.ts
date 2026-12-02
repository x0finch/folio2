import { Cause, Duration, Effect, Fiber, Schedule } from "effect";
import type { AssistantHost } from "@/lib/server/assistant/host";
import { logCategory, logTapeLogger } from "@/lib/server/effect-log";

// The process's one assistant host and the fibers that run it: the ticker, and the wakes a server
// function asks for. The host keeps every owner's bot (each with its own lock), so server functions
// and the ticker must share it.

/** First wait before a dead ticker is started again; doubles per death up to `TICKER_RESTART_MAX_MS`. */
export const TICKER_RESTART_BASE_MS = 1_000;
export const TICKER_RESTART_MAX_MS = 60_000;

let current: AssistantHost | undefined;
let ticking: Fiber.Fiber<unknown, unknown> | undefined;
const waking = new Set<Fiber.Fiber<void>>();

export const assistantHost = (): AssistantHost => {
  if (!current) throw new Error("assistant: not started yet");
  return current;
};

/** Adopts a host without ticking it; tests hand in one built on a scripted brain this way. */
export const attachAssistant = (host: AssistantHost): void => {
  current = host;
};

/**
 * Keeps `ticker` running: the host catches only typed errors, so a defect would otherwise stop every
 * user's assistant until the process restarts. Each death is logged, then restarted after a capped
 * backoff; interruption (shutdown) ends it.
 */
export const superviseTicker = (ticker: Effect.Effect<never>): Effect.Effect<never> =>
  ticker.pipe(
    Effect.sandbox,
    Effect.tapError((cause) =>
      Effect.logError("assistant ticker died, restarting").pipe(
        Effect.annotateLogs({ cause: Cause.pretty(cause) }),
      ),
    ),
    Effect.retry(
      Schedule.min([
        Schedule.exponential(Duration.millis(TICKER_RESTART_BASE_MS)),
        Schedule.spaced(Duration.millis(TICKER_RESTART_MAX_MS)),
      ]),
    ),
    Effect.catch((cause) => Effect.failCause(cause)),
    logCategory("assistant"),
    Effect.provide(logTapeLogger),
  );

/** Ticks `host` every `everyMs` until `stopAssistant`. */
export const startAssistant = (host: AssistantHost, everyMs: number): void => {
  attachAssistant(host);
  ticking ??= Effect.runFork(superviseTicker(host.run(Duration.millis(everyMs))));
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
