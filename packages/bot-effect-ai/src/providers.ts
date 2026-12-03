import { AnthropicClient, AnthropicLanguageModel, AnthropicTool } from "@effect/ai-anthropic";
import { OpenAiClient, OpenAiLanguageModel, OpenAiTool } from "@effect/ai-openai";
import { OpenRouterClient, OpenRouterLanguageModel } from "@effect/ai-openrouter";
import { Effect, Option, type Redacted, Schema } from "effect";
import type { LanguageModel, Tool } from "effect/ai";
import type { HttpClient } from "effect/http";
import { OPENAI_MIN_OUTPUT_TOKENS } from "./constants";
import { type Diagnose, NOT_FOUND_STATUS, OUT_OF_CREDIT, UNKNOWN_MODEL } from "./errors";
import type { Provider } from "./model-ref";

interface ModelOptions {
  readonly model: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly baseUrl: string | undefined;
}

/**
 * How the run that stopped without `finish` is made to call it: by forcing the tool choice, or,
 * where a forced choice is refused, by offering `finish` as the only tool.
 */
type FinishDemand = "forced" | "only-tool";

/** Everything the run loop does not share between providers. */
export interface ProviderAdapter {
  readonly languageModel: (
    options: ModelOptions,
  ) => Effect.Effect<LanguageModel.LanguageModel, never, HttpClient.HttpClient>;
  /** Caps one reply's output. */
  readonly withMaxTokens: (
    maxTokens: number,
  ) => <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly finishDemand: (model: string) => FinishDemand;
  readonly diagnose: Diagnose;
  /** The provider's own web search, run on its side and paid from the owner's key; absent where it has none. */
  readonly webSearch?: ((maxUses: number) => Tool.Any) | undefined;
}

const BILLING_ERROR_TYPE = "billing_error";
/** Anthropic reports an empty credit balance as a plain 400 `invalid_request_error`. */
const NO_CREDIT = /credit balance/i;

const anthropic: ProviderAdapter = {
  languageModel: ({ model, apiKey, baseUrl }) =>
    AnthropicLanguageModel.make({
      model,
      // The bot's tools carry plain JSON Schema, which strict mode's restrictions would reject.
      config: { strictJsonSchema: false },
    }).pipe(
      Effect.provideServiceEffect(
        AnthropicClient.AnthropicClient,
        AnthropicClient.make({ apiKey, apiUrl: baseUrl }),
      ),
    ),
  withMaxTokens: (maxTokens) => (call) =>
    call.pipe(AnthropicLanguageModel.withConfigOverride({ max_tokens: maxTokens })),
  // Current Claude models answer a forced `tool_choice` with a 400.
  finishDemand: () => "only-tool",
  diagnose: (reason, status) => {
    if (status === NOT_FOUND_STATUS) return UNKNOWN_MODEL;
    if (reason._tag !== "InvalidRequestError" && reason._tag !== "UnknownError") return undefined;
    if (reason.metadata?.anthropic?.errorType === BILLING_ERROR_TYPE) return OUT_OF_CREDIT;
    return NO_CREDIT.test(reason.description ?? "") ? OUT_OF_CREDIT : undefined;
  },
  // The basic version: every current model takes it, where the newer one needs the newest models.
  webSearch: (maxUses) => AnthropicTool.WebSearch_20250305({ maxUses }),
};

const OPENAI_MODEL_NOT_FOUND = "model_not_found";

const openai: ProviderAdapter = {
  languageModel: ({ model, apiKey, baseUrl }) =>
    OpenAiLanguageModel.make({
      model,
      // `store: false` keeps the owner's conversation out of OpenAI's 30-day response store; the
      // library then replays reasoning inline instead of by reference to a stored item.
      config: { strictJsonSchema: false, store: false },
    }).pipe(
      Effect.provideServiceEffect(
        OpenAiClient.OpenAiClient,
        OpenAiClient.make({ apiKey, apiUrl: baseUrl }),
      ),
    ),
  withMaxTokens: (maxTokens) => (call) =>
    call.pipe(
      OpenAiLanguageModel.withConfigOverride({
        max_output_tokens: Math.max(OPENAI_MIN_OUTPUT_TOKENS, maxTokens),
      }),
    ),
  finishDemand: () => "forced",
  diagnose: (reason, status) => {
    if (status === NOT_FOUND_STATUS) return UNKNOWN_MODEL;
    if (reason._tag !== "InvalidRequestError" && reason._tag !== "AuthenticationError")
      return undefined;
    // A model the project may not use comes back as 403 with the same code.
    return reason.metadata?.openai?.errorCode === OPENAI_MODEL_NOT_FOUND
      ? UNKNOWN_MODEL
      : undefined;
  },
  // OpenAI takes no cap on searches; the run stops offering it once the limit is spent.
  webSearch: () => OpenAiTool.WebSearch({}),
};

const BAD_REQUEST_STATUS = 400;
const FORBIDDEN_STATUS = 403;
// Unverified against OpenRouter's reference, which documents only the 404: seen in practice.
const OPENROUTER_INVALID_MODEL = /not a valid model/i;
const OPENROUTER_ANTHROPIC_PREFIX = "anthropic/";

/** A moderation refusal shares its 403 with a key that lacks permission; only its body tells. */
const ModerationBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({ metadata: Schema.Struct({ reasons: Schema.Array(Schema.Unknown) }) }),
  }),
);
const isModeration = (body: string | undefined): boolean =>
  body !== undefined && Option.isSome(Schema.decodeUnknownOption(ModerationBody)(body));

const openrouter: ProviderAdapter = {
  languageModel: ({ model, apiKey, baseUrl }) =>
    OpenRouterLanguageModel.make({ model }).pipe(
      Effect.provideServiceEffect(
        OpenRouterClient.OpenRouterClient,
        OpenRouterClient.make({ apiKey, apiUrl: baseUrl }),
      ),
    ),
  withMaxTokens: (maxTokens) => (call) =>
    call.pipe(OpenRouterLanguageModel.withConfigOverride({ max_tokens: maxTokens })),
  // The request is handed to the upstream as is, so Claude's refusal of a forced choice applies.
  finishDemand: (model) => (model.startsWith(OPENROUTER_ANTHROPIC_PREFIX) ? "only-tool" : "forced"),
  diagnose: (reason, status) => {
    if (status === NOT_FOUND_STATUS) return UNKNOWN_MODEL;
    if (status === BAD_REQUEST_STATUS && "description" in reason)
      return OPENROUTER_INVALID_MODEL.test(reason.description ?? "") ? UNKNOWN_MODEL : undefined;
    if (status === FORBIDDEN_STATUS && "http" in reason && isModeration(reason.http?.body))
      return { failure: "fatal", label: "refused by content policy" };
    // An upstream that fails after OpenRouter answered 200 leaves an error where the reply
    // should be, which the library can only read as a malformed response.
    if (reason._tag === "InvalidResponseError")
      return { failure: "retryable", label: "provider returned no reply" };
    return undefined;
  },
};

export const ADAPTERS: Record<Provider, ProviderAdapter> = { anthropic, openai, openrouter };
