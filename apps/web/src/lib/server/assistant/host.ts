import { type BotHost, type Brain, makeHost } from "@folio/bot";
import { effectAiBrainLayer } from "@folio/bot-effect-ai";
import { FolioHttpClient } from "@folio/upstreams";
import { Effect, Layer } from "effect";
import { logTapeLogger } from "@/lib/server/effect-log";
import { assistantConfig, makeZoneBook } from "./capabilities";
import { withoutHttpTracing } from "./http";
import { folioModelSourceLayer } from "./model-keys";
import { postgresBotStoreLayer } from "./store";
import { folioTransportLayer } from "./transport";

/** How often the host looks for due runs and due messages across every assistant. */
export const ASSISTANT_TICK_MS = 5_000;

/** The model providers' brain, on the app's HTTP client. */
const providerBrainLayer: Layer.Layer<Brain> = effectAiBrainLayer().pipe(
  Layer.provide(Layer.mergeAll(folioModelSourceLayer, FolioHttpClient)),
);

/** One host for the process: every user's assistant, ticked together. */
export const makeAssistantHost = (brain: Layer.Layer<Brain> = providerBrainLayer): BotHost => {
  const host = Effect.runSync(
    makeHost(assistantConfig(makeZoneBook())).pipe(
      Effect.provide(Layer.mergeAll(postgresBotStoreLayer, brain, folioTransportLayer)),
    ),
  );
  return {
    ...host,
    run: (every) => host.run(every).pipe(withoutHttpTracing, Effect.provide(logTapeLogger)),
  };
};
