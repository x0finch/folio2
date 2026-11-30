import type { BrainFailure } from "@folio/bot";
import { Data, Duration, Effect, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { EffectAiBrainSettings } from "./brain";
import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_MODELS_MAX_PAGES,
  ANTHROPIC_MODELS_PAGE_SIZE,
  DEFAULT_BASE_URLS,
  MODEL_LIST_TIMEOUT_MS,
  TOKENS_PER_MILLION,
} from "./constants";
import { encodeModelRef, PROVIDERS, type Provider } from "./model-ref";

/** A model an owner can pick: every one listed can call tools, which the bot cannot do without. */
export interface ModelEntry {
  /** The string form a pick travels as. */
  readonly ref: string;
  readonly provider: Provider;
  readonly id: string;
  readonly name: string;
  readonly contextLength?: number | undefined;
  /** USD per million tokens. */
  readonly pricing?: { readonly input: number; readonly output: number } | undefined;
}

/** A provider's list could not be read; `failure` uses the brain's kinds, `detail` holds no secret. */
export class ModelListError extends Data.TaggedError("bot-effect-ai/ModelListError")<{
  readonly provider: Provider;
  readonly failure: BrainFailure;
  readonly detail: string;
}> {
  override get message() {
    return `${this.provider} models ${this.failure}: ${this.detail}`;
  }
}

export type ProviderModels =
  | {
      readonly _tag: "Listed";
      readonly provider: Provider;
      readonly models: ReadonlyArray<ModelEntry>;
    }
  | {
      readonly _tag: "Failed";
      readonly provider: Provider;
      readonly failure: BrainFailure;
      readonly detail: string;
    };

export type KeyCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: BrainFailure; readonly detail: string };

type Settings = Pick<EffectAiBrainSettings, "baseUrls">;
type Key = Redacted.Redacted<string>;

/**
 * OpenAI's model list carries ids only, with no capability data, so the chat models that can call
 * tools are recognised by their id. A heuristic: a new family is hidden until it is named here.
 */
const OPENAI_TOOL_MODELS = {
  families: /^(?:ft:)?(?:gpt-\d|o\d)/,
  // Embeddings, audio, images, moderation, realtime and legacy completions share those prefixes,
  // as do chat models without tool calling.
  excluded:
    /embedding|audio|tts|transcribe|whisper|image|dall-e|moderation|realtime|instruct|search|deep-research|computer-use|^o1-(?:mini|preview)/,
} as const;

const OPENAI_LOWERCASE_WORDS: ReadonlySet<string> = new Set(["mini", "nano"]);
const OPENAI_GPT_PREFIX = "gpt-";
const OPENAI_DATED_ID = /^(.*)-(\d{4}-\d{2}-\d{2})$/;
const OPENAI_INSUFFICIENT_QUOTA = "insufficient_quota";
const OPENROUTER_TOOLS_PARAMETER = "tools";

const UNAUTHORIZED_STATUS = 401;
const PAYMENT_REQUIRED_STATUS = 402;
const FORBIDDEN_STATUS = 403;
const REQUEST_TIMEOUT_STATUS = 408;
const TOO_MANY_REQUESTS_STATUS = 429;
const FIRST_ERROR_STATUS = 400;
const FIRST_SERVER_ERROR_STATUS = 500;

const ErrorBody = Schema.Struct({
  error: Schema.Struct({
    code: Schema.optional(Schema.Unknown),
    type: Schema.optional(Schema.Unknown),
  }),
});
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const Listing = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeListing = Schema.decodeUnknownOption(Listing);

const AnthropicModel = Schema.Struct({
  id: Schema.NonEmptyString,
  display_name: Schema.NonEmptyString,
  created_at: Schema.String,
  max_input_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const OpenAiModel = Schema.Struct({ id: Schema.NonEmptyString, created: Schema.Finite });

const OpenRouterModel = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  created: Schema.optional(Schema.Finite),
  context_length: Schema.optional(Schema.NullOr(Schema.Finite)),
  pricing: Schema.optional(Schema.Unknown),
  supported_parameters: Schema.Array(Schema.String),
});

const decodeOpenRouterPricing = Schema.decodeUnknownOption(
  Schema.Struct({ prompt: Schema.Unknown, completion: Schema.Unknown }),
);

/** Sorted newest first, then by id so the order never depends on the provider's. */
interface Dated {
  readonly entry: ModelEntry;
  readonly createdAt: number;
}

const newestFirst = (models: ReadonlyArray<Dated>): ReadonlyArray<ModelEntry> =>
  models
    .toSorted((a, b) => b.createdAt - a.createdAt || a.entry.id.localeCompare(b.entry.id))
    .map((model) => model.entry);

/** A malformed entry is skipped: one odd model must not hide the rest of the list. */
const entriesOf = <A>(
  items: ReadonlyArray<unknown>,
  schema: Schema.Decoder<A>,
  toDated: (item: A) => Dated | undefined,
): ReadonlyArray<Dated> => {
  const decode = Schema.decodeUnknownOption(schema);
  return items.flatMap((item) => {
    const dated = Option.getOrUndefined(Option.map(decode(item), toDated));
    return dated === undefined ? [] : [dated];
  });
};

const entry = (provider: Provider, id: string, name: string): ModelEntry => ({
  ref: encodeModelRef({ provider, model: id }),
  provider,
  id,
  name,
});

const capitalized = (word: string): string =>
  OPENAI_LOWERCASE_WORDS.has(word) ? word : `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** "gpt-4.1-mini-2025-04-14" reads as "GPT-4.1 mini (2025-04-14)"; other ids are kept as they are. */
const openAiModelName = (id: string): string => {
  const [, base = id, date] = OPENAI_DATED_ID.exec(id) ?? [];
  const suffix = date === undefined ? "" : ` (${date})`;
  if (!base.startsWith(OPENAI_GPT_PREFIX)) return `${base}${suffix}`;
  const [version = "", ...words] = base.slice(OPENAI_GPT_PREFIX.length).split("-");
  return `${[`GPT-${version}`, ...words.map(capitalized)].join(" ")}${suffix}`;
};

/** Per token as a decimal string on the wire; a negative price marks a router, not a model. */
const perMillion = (perToken: unknown): number | undefined => {
  if (typeof perToken !== "string" && typeof perToken !== "number") return undefined;
  const price = Number(perToken);
  if (perToken === "" || !Number.isFinite(price) || price < 0) return undefined;
  return Number((price * TOKENS_PER_MILLION).toPrecision(12));
};

/** A price that cannot be read costs the model its price, not its place in the list. */
const pricingOf = (pricing: unknown): ModelEntry["pricing"] => {
  const prices = Option.getOrUndefined(decodeOpenRouterPricing(pricing));
  const input = perMillion(prices?.prompt);
  const output = perMillion(prices?.completion);
  return input === undefined || output === undefined ? undefined : { input, output };
};

const failed = (provider: Provider, failure: BrainFailure, detail: string): ModelListError =>
  new ModelListError({ provider, failure, detail });

const statusFailure = (provider: Provider, status: number, body: unknown): ModelListError => {
  const http = `(HTTP ${status})`;
  if (status === UNAUTHORIZED_STATUS || status === FORBIDDEN_STATUS)
    return failed(provider, "budget", `authentication failed ${http}`);
  if (status === PAYMENT_REQUIRED_STATUS)
    return failed(provider, "budget", `out of credit ${http}`);
  if (status === TOO_MANY_REQUESTS_STATUS) {
    const error = Option.getOrUndefined(decodeErrorBody(body))?.error;
    return error?.code === OPENAI_INSUFFICIENT_QUOTA || error?.type === OPENAI_INSUFFICIENT_QUOTA
      ? failed(provider, "budget", `quota exhausted ${http}`)
      : failed(provider, "retryable", `rate limited ${http}`);
  }
  if (status === REQUEST_TIMEOUT_STATUS || status >= FIRST_SERVER_ERROR_STATUS)
    return failed(provider, "retryable", `provider unavailable ${http}`);
  return failed(provider, "fatal", `request rejected ${http}`);
};

const baseUrlOf = (provider: Provider, settings: Settings | undefined): string =>
  settings?.baseUrls?.[provider] ?? DEFAULT_BASE_URLS[provider];

const authorized = (
  provider: Provider,
  key: Key,
  request: HttpClientRequest.HttpClientRequest,
): HttpClientRequest.HttpClientRequest =>
  provider === "anthropic"
    ? HttpClientRequest.setHeaders(request, {
        "x-api-key": Redacted.value(key),
        "anthropic-version": ANTHROPIC_API_VERSION,
      })
    : HttpClientRequest.bearerToken(request, key);

const getJson = (
  provider: Provider,
  key: Key,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<unknown, ModelListError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http
      .execute(HttpClientRequest.acceptJson(authorized(provider, key, request)))
      .pipe(Effect.mapError(() => failed(provider, "retryable", "network error")));
    const body = yield* Effect.option(response.json);
    if (response.status >= FIRST_ERROR_STATUS)
      return yield* statusFailure(provider, response.status, Option.getOrUndefined(body));
    if (Option.isNone(body))
      return yield* failed(provider, "fatal", "unreadable provider response");
    return body.value;
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(MODEL_LIST_TIMEOUT_MS),
      orElse: () => Effect.fail(failed(provider, "retryable", "timed out")),
    }),
  );

const listingOf = (provider: Provider, body: unknown) => {
  const listing = decodeListing(body);
  return Option.isSome(listing)
    ? Effect.succeed(listing.value)
    : Effect.fail(failed(provider, "fatal", "unreadable provider response"));
};

const anthropicPage = (key: Key, base: string, afterId: string | undefined) =>
  Effect.flatMap(
    getJson(
      "anthropic",
      key,
      HttpClientRequest.get(`${base}/v1/models`, {
        urlParams: { limit: ANTHROPIC_MODELS_PAGE_SIZE, after_id: afterId },
      }),
    ),
    (body) => listingOf("anthropic", body),
  );

const listAnthropic = (key: Key, base: string) =>
  Effect.gen(function* () {
    const items: Array<unknown> = [];
    let afterId: string | undefined;
    for (let page = 0; page < ANTHROPIC_MODELS_MAX_PAGES; page++) {
      const listing = yield* anthropicPage(key, base, afterId);
      items.push(...listing.data);
      afterId = listing.last_id ?? undefined;
      if (listing.has_more !== true || afterId === undefined) break;
    }
    // Every model the endpoint lists calls tools, so there is nothing to filter on.
    return entriesOf(items, AnthropicModel, (model) => {
      const createdAt = Date.parse(model.created_at);
      return {
        createdAt: Number.isNaN(createdAt) ? 0 : createdAt,
        entry: {
          ...entry("anthropic", model.id, model.display_name),
          contextLength: model.max_input_tokens ?? undefined,
        },
      };
    });
  });

const listOpenAi = (key: Key, base: string) =>
  Effect.gen(function* () {
    const body = yield* getJson("openai", key, HttpClientRequest.get(`${base}/models`));
    const listing = yield* listingOf("openai", body);
    return entriesOf(listing.data, OpenAiModel, (model) =>
      OPENAI_TOOL_MODELS.families.test(model.id) && !OPENAI_TOOL_MODELS.excluded.test(model.id)
        ? { createdAt: model.created, entry: entry("openai", model.id, openAiModelName(model.id)) }
        : undefined,
    );
  });

const listOpenRouter = (key: Key, base: string) =>
  Effect.gen(function* () {
    const body = yield* getJson(
      "openrouter",
      key,
      HttpClientRequest.get(`${base}/models`, {
        urlParams: { supported_parameters: OPENROUTER_TOOLS_PARAMETER },
      }),
    );
    const listing = yield* listingOf("openrouter", body);
    return entriesOf(listing.data, OpenRouterModel, (model) =>
      model.supported_parameters.includes(OPENROUTER_TOOLS_PARAMETER)
        ? {
            createdAt: model.created ?? 0,
            entry: {
              ...entry("openrouter", model.id, model.name),
              contextLength: model.context_length ?? undefined,
              pricing: pricingOf(model.pricing),
            },
          }
        : undefined,
    );
  });

const LISTERS = { anthropic: listAnthropic, openai: listOpenAi, openrouter: listOpenRouter };

/**
 * The library's HTTP span records every header, the key among them, so tracing is off around the
 * request and the span that remains names only the provider.
 */
const traced =
  (name: string, provider: Provider) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.withTracerEnabled(false),
      Effect.withSpan(name, { kind: "client", attributes: { "bot.provider": provider } }),
    );

/** The models this key can use that can call tools, newest first. */
export const listModels = (
  provider: Provider,
  key: Key,
  settings?: Settings,
): Effect.Effect<ReadonlyArray<ModelEntry>, ModelListError, HttpClient.HttpClient> =>
  LISTERS[provider](key, baseUrlOf(provider, settings)).pipe(
    Effect.map(newestFirst),
    traced("bot.models.list", provider),
  );

/** Every provider the owner has a key for, side by side: one that fails never hides the others. */
export const listAllModels = (
  keys: Partial<Record<Provider, Key>>,
  settings?: Settings,
): Effect.Effect<ReadonlyArray<ProviderModels>, never, HttpClient.HttpClient> =>
  Effect.forEach(
    PROVIDERS.flatMap((provider) => {
      const key = keys[provider];
      return key === undefined ? [] : [{ provider, key }];
    }),
    ({ provider, key }) =>
      listModels(provider, key, settings).pipe(
        Effect.map((models): ProviderModels => ({ _tag: "Listed", provider, models })),
        Effect.catch(({ failure, detail }) =>
          Effect.succeed<ProviderModels>({ _tag: "Failed", provider, failure, detail }),
        ),
      ),
    { concurrency: "unbounded" },
  );

const keyProbe = (provider: Provider, base: string): HttpClientRequest.HttpClientRequest => {
  if (provider === "anthropic")
    return HttpClientRequest.get(`${base}/v1/models`, { urlParams: { limit: 1 } });
  // OpenRouter may serve its model list without checking the key; its key endpoint always does.
  return HttpClientRequest.get(provider === "openrouter" ? `${base}/key` : `${base}/models`);
};

/** One cheap authenticated request: whether the key works, or why not. */
export const checkKey = (
  provider: Provider,
  key: Key,
  settings?: Settings,
): Effect.Effect<KeyCheck, never, HttpClient.HttpClient> =>
  getJson(provider, key, keyProbe(provider, baseUrlOf(provider, settings))).pipe(
    Effect.as<KeyCheck>({ ok: true }),
    Effect.catch(({ failure, detail }) => Effect.succeed<KeyCheck>({ ok: false, failure, detail })),
    traced("bot.models.check-key", provider),
  );
