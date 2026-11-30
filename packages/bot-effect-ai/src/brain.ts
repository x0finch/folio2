import { AnthropicClient, AnthropicLanguageModel } from "@effect/ai-anthropic";
import {
  type BotTool,
  Brain,
  BrainError,
  type BrainInput,
  type BrainResult,
  type StoreError,
  totalTokens,
  type Usage,
  ZERO_USAGE,
} from "@folio/bot";
import { Effect, type JsonSchema, Layer, Option, Schema } from "effect";
import { Prompt, type Response, Tool, Toolkit } from "effect/ai";
import { HttpClient } from "effect/http";
import { ApiKeySource } from "./api-key-source";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  FALLBACK_SUMMARY_TEXT_CHARS,
  FINISH_DEMAND,
  FINISH_DESCRIPTION,
  FINISH_TOOL,
} from "./constants";
import { toBrainError } from "./errors";
import { systemPrompt } from "./prompt";

export interface EffectAiBrainSettings {
  /** Anthropic model id. */
  readonly model: string;
  /** Another origin speaking the Messages API: a gateway, or a fake in tests. */
  readonly baseUrl?: string | undefined;
  /** Cap on one model reply. */
  readonly maxOutputTokens?: number | undefined;
}

interface Deps {
  readonly settings: EffectAiBrainSettings;
  readonly keys: ApiKeySource["Service"];
  readonly http: HttpClient.HttpClient;
}

const ToolFailure = Schema.Struct({ error: Schema.String });

const FinishArgs = Schema.Struct({ text: Schema.String, summary: Schema.NonEmptyString });
const decodeFinish = Schema.decodeUnknownOption(FinishArgs);

const FINISH: Pick<BotTool, "name" | "description" | "parameters"> = {
  name: FINISH_TOOL,
  description: FINISH_DESCRIPTION,
  parameters: {
    type: "object",
    properties: { text: { type: "string" }, summary: { type: "string", minLength: 1 } },
    required: ["text", "summary"],
  },
};
const FINISH_ACK = "The run has ended.";
const FINISH_REJECTED = {
  error: `${FINISH_TOOL} needs text (string, may be empty) and summary (non-empty string)`,
};
const STORE_FAILURE_RESULT = { error: "storage is unavailable; the run is ending" };

/** `failureMode: "return"` is what shows a failure to the model instead of failing the call. */
const declare = (tool: Pick<BotTool, "name" | "description" | "parameters">) =>
  Tool.dynamic(tool.name, {
    description: tool.description,
    parameters: tool.parameters as JsonSchema.JsonSchema,
    success: Schema.Unknown,
    failure: ToolFailure,
    failureMode: "return",
  });

/** The provider's input total already counts cache reads and writes. */
const add = (spent: Usage, call: Response.Usage): Usage => ({
  inputTokens: spent.inputTokens + (call.inputTokens.total ?? 0),
  outputTokens: spent.outputTokens + (call.outputTokens.total ?? 0),
});

const excerpt = (text: string): string =>
  text.length <= FALLBACK_SUMMARY_TEXT_CHARS
    ? text
    : `${text.slice(0, FALLBACK_SUMMARY_TEXT_CHARS)}…`;

const makeRun =
  ({ settings, keys, http }: Deps) =>
  (input: BrainInput): Effect.Effect<BrainResult, BrainError> =>
    Effect.gen(function* () {
      const { limits } = input;
      const maxOutputTokens = settings.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

      const apiKey = yield* keys
        .keyFor(input.owner)
        .pipe(
          Effect.mapError(
            (error) => new BrainError({ failure: "budget", detail: `no API key: ${error.reason}` }),
          ),
        );
      const client = yield* AnthropicClient.make({ apiKey, apiUrl: settings.baseUrl }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      const model = yield* AnthropicLanguageModel.make({
        model: settings.model,
        // The bot's tools carry plain JSON Schema, which strict mode's restrictions would reject.
        config: { strictJsonSchema: false },
      }).pipe(Effect.provideService(AnthropicClient.AnthropicClient, client));

      let usage: Usage = ZERO_USAGE;
      let modelCalls = 0;
      let lastText = "";
      let finished: typeof FinishArgs.Type | undefined;
      let storeFailure: StoreError | undefined;
      const used: Array<string> = [];

      const handlerOf = (tool: BotTool) => (args: unknown) =>
        Effect.gen(function* () {
          if (storeFailure !== undefined) return yield* Effect.fail(STORE_FAILURE_RESULT);
          used.push(tool.name);
          return yield* tool.execute(args).pipe(
            // An `undefined` result has no JSON form to hand back to the model.
            Effect.map((result) => result ?? null),
            Effect.catchTag("bot/ToolError", (error) => Effect.fail({ error: error.reason })),
            // The toolkit would hand this to the model as one more tool failure; the loop reads
            // it back after the step and fails the run instead.
            Effect.catchTag("bot/StoreError", (error) => {
              storeFailure = error;
              return Effect.fail(STORE_FAILURE_RESULT);
            }),
            // Tracing is off around the model call this runs inside; a tool's own work is ours.
            Effect.withSpan("bot.brain.tool", { attributes: { "bot.tool": tool.name } }),
            Effect.withTracerEnabled(true),
          );
        });

      // Declared last, so the adapter's own `finish` wins over a bot tool of the same name.
      const toolkit = Toolkit.make(...[...input.tools, FINISH].map(declare));
      const handlers = yield* toolkit.toHandlers({
        ...Object.fromEntries(input.tools.map((tool) => [tool.name, handlerOf(tool)])),
        [FINISH_TOOL]: (args: unknown) =>
          Effect.gen(function* () {
            const parsed = decodeFinish(args);
            if (Option.isNone(parsed)) return yield* Effect.fail(FINISH_REJECTED);
            finished = parsed.value;
            return FINISH_ACK;
          }),
      });
      const handled = yield* Effect.provide(toolkit, handlers);

      const call = (prompt: Prompt.Prompt, demandFinish: boolean) =>
        model
          .generateText({
            prompt,
            toolkit: handled,
            // One at a time: the kernel counts and caps tool calls as they happen.
            concurrency: 1,
            toolChoice: demandFinish ? { tool: FINISH_TOOL } : "auto",
          })
          .pipe(
            AnthropicLanguageModel.withConfigOverride({
              max_tokens: Math.min(maxOutputTokens, limits.maxTokens - totalTokens(usage)),
            }),
            // The library's spans end with its error, which quotes the upstream body and the
            // request URL, and its HTTP span records every header. Ours is allow-listed instead.
            Effect.withTracerEnabled(false),
            Effect.mapError((error) => toBrainError(error, usage)),
            Effect.tap((response) =>
              Effect.annotateCurrentSpan({
                "bot.input_tokens": response.usage.inputTokens.total ?? 0,
                "bot.output_tokens": response.usage.outputTokens.total ?? 0,
              }),
            ),
            Effect.withSpan("bot.brain.model-call", {
              kind: "client",
              attributes: {
                "bot.run": input.runId,
                "bot.model": settings.model,
                "bot.model_call": modelCalls + 1,
              },
            }),
          );

      const done = (text: string, summary: string) =>
        Effect.gen(function* () {
          if (text === "") return { usage, summary };
          yield* input.emit({ type: "text-delta", delta: text });
          return { text, usage, summary };
        });

      const cutShort = (limit: string) =>
        Effect.gen(function* () {
          if (modelCalls === 0)
            return yield* new BrainError({
              failure: "fatal",
              detail: `${limit} before the first model call`,
              usage,
            });
          yield* Effect.logWarning("bot run cut short", { runId: input.runId, limit });
          const tools = used.length === 0 ? "No tool was used." : `Tools used: ${used.join(", ")}.`;
          const words = lastText === "" ? "" : ` Last words: ${excerpt(lastText)}`;
          return yield* done(
            lastText,
            `Cut short: ${limit} before the run finished. ${tools}${words}`,
          );
        });

      let prompt = Prompt.make([
        { role: "system", content: systemPrompt(input.picture) },
        { role: "user", content: input.trigger.instruction },
      ]);
      let demanded = false;

      while (true) {
        if (modelCalls >= limits.maxModelCalls)
          return yield* cutShort(`model call limit (${limits.maxModelCalls}) reached`);
        if (totalTokens(usage) >= limits.maxTokens)
          return yield* cutShort(`token limit (${limits.maxTokens}) reached`);

        const response = yield* call(prompt, demanded);
        modelCalls += 1;
        usage = add(usage, response.usage);
        if (response.text !== "") lastText = response.text;

        if (storeFailure !== undefined)
          return yield* new BrainError({
            failure: "retryable",
            detail: `a tool could not reach the store (${storeFailure.op})`,
            usage,
          });
        if (finished !== undefined) return yield* done(finished.text, finished.summary);

        if (demanded) {
          yield* Effect.logWarning("bot run ended without a summary", { runId: input.runId });
          const said = lastText === "" ? "It said nothing." : `It said: ${excerpt(lastText)}`;
          return yield* done(lastText, `The run ended without writing a summary. ${said}`);
        }

        prompt = Prompt.concat(prompt, Prompt.fromResponseParts(response.content));
        if (response.toolCalls.length > 0) continue;
        demanded = true;
        prompt = Prompt.concat(prompt, Prompt.make(FINISH_DEMAND));
      }
    }).pipe(
      Effect.withSpan("bot.brain.run", {
        attributes: { "bot.run": input.runId, "bot.model": settings.model },
      }),
    );

/**
 * A `Brain` on Effect AI's Anthropic provider. Each run asks `ApiKeySource` for its owner's key
 * and builds its own provider client, so no key outlives the run or is shared between owners.
 */
export const effectAiBrainLayer = (
  settings: EffectAiBrainSettings,
): Layer.Layer<Brain, never, ApiKeySource | HttpClient.HttpClient> =>
  Layer.effect(
    Brain,
    Effect.gen(function* () {
      const keys = yield* ApiKeySource;
      const http = yield* HttpClient.HttpClient;
      return Brain.of({ run: makeRun({ settings, keys, http }) });
    }),
  );
