import type { Provider } from "@folio/bot-effect-ai";
import { FolioHttpClient } from "@folio/upstreams";
import { Effect } from "effect";
import { constTrue } from "effect/Function";
import { HttpClient } from "effect/http";
import { config } from "@/lib/server/platform/config";

/**
 * The library's HTTP spans record full URLs and every header, a model key among them; requests to
 * the model providers run with that tracing off.
 */
export const withoutHttpTracing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, HttpClient.TracerDisabledWhen, constTrue);

/** A request to a model provider on the app's HTTP client, untraced. */
export const withProviderHttp = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Effect.Effect<A, E> => effect.pipe(withoutHttpTracing, Effect.provide(FolioHttpClient));

/** The providers' origins the deployment overrides; the rest keep their own. */
export const modelBaseUrls = (): Partial<Record<Provider, string>> => {
  const urls: Partial<Record<Provider, string>> = {
    anthropic: config("ANTHROPIC_BASE_URL"),
    openai: config("OPENAI_BASE_URL"),
    openrouter: config("OPENROUTER_BASE_URL"),
  };
  return Object.fromEntries(Object.entries(urls).filter(([, url]) => url !== undefined));
};
