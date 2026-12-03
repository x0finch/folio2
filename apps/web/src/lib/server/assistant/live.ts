import type { BotSignal } from "@folio/bot";
import { Effect, type Scope, Stream } from "effect";
import type { LiveEvent } from "@/lib/core/assistant-live";
import { currentAssistant } from "@/lib/server/runtime";
import { asHandlerFailure, readAssistant } from "./state";

// What an open Assistant page hears as it happens: a run starting, the tool it is using, a run
// ending, a message settling. Only what happened, never what was said: the page fetches the thread
// for that, through the same masked rendering as every other read.

/** Under the idle timeout of the proxy in front of the app (Fly's is 60 s), so an idle stream stays open. */
export const LIVE_HEARTBEAT_MS = 25_000;
/** What the browser waits before it reconnects on its own, if the page's own backoff is not running. */
const LIVE_RETRY_MS = 5_000;

const liveEventOf = (signal: BotSignal): LiveEvent | null => {
  switch (signal._tag) {
    case "RunStarted":
      return { type: "run-started", kind: signal.kind };
    case "Part":
      return signal.part.type === "tool-call" ? { type: "tool", name: signal.part.name } : null;
    case "RunEnded":
      return { type: "run-ended" };
    case "MessageSettled":
      return { type: "message" };
  }
};

const sseFrame = (event: LiveEvent): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** A comment line: the browser ignores it, the proxy sees traffic. */
export const HEARTBEAT_FRAME = ": ping\n\n";

/**
 * The event stream's text: a retry hint once subscribed (so a page that saw it misses nothing
 * after), then each event as it happens, with a heartbeat between.
 */
export const liveStream = (
  subscribe: Effect.Effect<Stream.Stream<BotSignal>, never, Scope.Scope>,
): Stream.Stream<string> =>
  Stream.merge(
    Stream.unwrap(
      Effect.map(subscribe, (signals) =>
        Stream.concat(
          Stream.make(`retry: ${LIVE_RETRY_MS}\n\n`),
          signals.pipe(
            Stream.map(liveEventOf),
            Stream.filter((event): event is LiveEvent => event !== null),
            Stream.map(sseFrame),
          ),
        ),
      ),
    ),
    // The first tick is at once; the open line above already says the stream is up.
    Stream.tick(LIVE_HEARTBEAT_MS).pipe(
      Stream.drop(1),
      Stream.map(() => HEARTBEAT_FRAME),
    ),
  );

/**
 * The current user's assistant's signals, or null when it may not run (no key, no default): asking
 * the host for a bot would create one, and a dormant assistant has nothing to say.
 */
export const liveSignals = Effect.gen(function* () {
  const { readiness } = yield* readAssistant;
  if (readiness.state !== "ready") return null;
  const bot = yield* currentAssistant;
  return bot.subscribe;
}).pipe(asHandlerFailure);
