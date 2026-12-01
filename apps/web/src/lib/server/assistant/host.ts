import { type BotHost, type Brain, makeHost } from "@folio/bot";
import { effectAiBrainLayer } from "@folio/bot-effect-ai";
import { FolioHttpClient } from "@folio/upstreams";
import { Effect, Layer } from "effect";
import { logTapeLogger } from "@/lib/server/effect-log";
import { assistantConfig, makeZoneBook } from "./capabilities";
import { modelBaseUrls, withoutHttpTracing } from "./http";
import { folioModelSourceLayer } from "./model-keys";
import { postgresBotStoreLayer } from "./store";
import { folioTransportLayer } from "./transport";

/** How often the host looks for due runs and due messages across every assistant. */
export const ASSISTANT_TICK_MS = 5_000;

/** The model providers' brain, on the app's HTTP client. */
const providerBrainLayer = (): Layer.Layer<Brain> =>
  effectAiBrainLayer({ baseUrls: modelBaseUrls() }).pipe(
    Layer.provide(Layer.mergeAll(folioModelSourceLayer, FolioHttpClient)),
  );

export interface AssistantHost extends BotHost {
  /** Runs what is due for one owner now, instead of on the next tick. Never fails. */
  readonly wake: (owner: string) => Effect.Effect<void>;
}

/** One host for the process: every user's assistant, ticked together. */
export const makeAssistantHost = (
  brain: Layer.Layer<Brain> = providerBrainLayer(),
): AssistantHost => {
  const host = Effect.runSync(
    makeHost(assistantConfig(makeZoneBook())).pipe(
      Effect.provide(Layer.mergeAll(postgresBotStoreLayer, brain, folioTransportLayer)),
    ),
  );
  const asTicked = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(withoutHttpTracing, Effect.provide(logTapeLogger));
  return {
    ...host,
    run: (every) => asTicked(host.run(every)),
    // The bot's own lock keeps this and a tick from running the same event twice.
    wake: (owner) =>
      asTicked(
        Effect.flatMap(host.bot(owner), (bot) => bot.drain).pipe(
          Effect.catch((error) =>
            Effect.logWarning("assistant wake failed").pipe(
              Effect.annotateLogs({ error: error.message }),
            ),
          ),
        ),
      ),
  };
};
