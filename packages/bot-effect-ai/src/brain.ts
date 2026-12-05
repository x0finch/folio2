import {
  type BotTool,
  Brain,
  BrainError,
  type BrainInput,
  type BrainResult,
  type ChoreInput,
  type ChoreResult,
  type StoreError,
  ToolError,
  totalTokens,
  type Usage,
  ZERO_USAGE,
} from "@folio/bot";
import { Effect, type JsonSchema, Layer, Option, Schema, Stream } from "effect";
import { Prompt, type Response, Tool, Toolkit } from "effect/ai";
import { HttpClient } from "effect/http";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  FALLBACK_SUMMARY_TEXT_CHARS,
  FINISH_DEMAND,
  FINISH_DESCRIPTION,
  FINISH_TOOL,
  LOAD_TOOLS,
  LOAD_TOOLS_DESCRIPTION,
} from "./constants";
import { toBrainError } from "./errors";
import { encodeModelRef, type ModelRef, type Provider, parseModelRef } from "./model-ref";
import { ModelSource, type ModelUnavailable, type ResolvedModel } from "./model-source";
import { moreToolsSection, systemPrompt } from "./prompt";
import { ADAPTERS, type ProviderAdapter } from "./providers";
import { streamedText } from "./streamed-text";

export interface EffectAiBrainSettings {
  /** Cap on one model reply. */
  readonly maxOutputTokens?: number | undefined;
  /**
   * Another origin per provider, in the form its API client takes: a gateway, or a fake in
   * tests. Anthropic's is a bare origin; OpenAI's and OpenRouter's end in their `/v1`.
   */
  readonly baseUrls?: Partial<Record<Provider, string>> | undefined;
}

interface Deps {
  readonly settings: EffectAiBrainSettings;
  readonly models: ModelSource["Service"];
  readonly http: HttpClient.HttpClient;
}

const ToolFailure = Schema.Struct({ error: Schema.String });

const FinishArgs = Schema.Struct({
  text: Schema.String,
  summary: Schema.NonEmptyString,
  topic: Schema.optional(Schema.String),
});
const decodeFinish = Schema.decodeUnknownOption(FinishArgs);
const decodeLoad = Schema.decodeUnknownOption(
  Schema.Struct({ names: Schema.NonEmptyArray(Schema.String) }),
);

const FINISH: Pick<BotTool, "name" | "description" | "parameters"> = {
  name: FINISH_TOOL,
  description: FINISH_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      text: { type: "string" },
      summary: { type: "string", minLength: 1 },
      topic: { type: "string" },
    },
    required: ["text", "summary"],
  },
};
const FINISH_ACK = "The run has ended.";
const FINISH_REJECTED = {
  error: `${FINISH_TOOL} needs text (string, may be empty) and summary (non-empty string)`,
};
const STORE_FAILURE_RESULT = { error: "storage is unavailable; the run is ending" };
/** A reply that broke off: the provider reported an error inside it, or it ended unfinished. */
const BROKEN_REPLY = "provider unavailable";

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

/** One search the provider ran, as the kernel is told of it. */
interface NativeSearch {
  readonly query: string;
  readonly results: ReadonlyArray<string>;
  readonly cited: ReadonlyArray<string>;
}

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const urlsOf = (items: unknown): ReadonlyArray<string> =>
  Array.isArray(items)
    ? items.flatMap((item) => {
        const url = fieldOf(item, "url");
        return typeof url === "string" ? [url] : [];
      })
    : [];

/**
 * The provider-run searches in one answer: Anthropic puts the query in the call and the results in
 * its result; OpenAI puts both in the call's action. Cited pages are the answer's url sources.
 */
const nativeSearches = (
  content: ReadonlyArray<Response.AnyPart>,
  toolName: string,
): ReadonlyArray<NativeSearch> => {
  const cited = [
    ...new Set(
      content.flatMap((part) =>
        part.type === "source" && part.sourceType === "url" ? [String(part.url)] : [],
      ),
    ),
  ];
  const calls = content.filter(
    (part): part is Response.ToolCallPart<string, unknown> =>
      part.type === "tool-call" && part.providerExecuted && part.name === toolName,
  );
  return calls.map((call, index) => {
    const action = fieldOf(call.params, "action");
    const queries = fieldOf(action, "queries");
    const query =
      fieldOf(call.params, "query") ??
      fieldOf(action, "query") ??
      (Array.isArray(queries) ? queries.join("; ") : undefined);
    const result = content.find(
      (part) => part.type === "tool-result" && part.providerExecuted && part.id === call.id,
    );
    const outcome = result?.type === "tool-result" ? result.result : undefined;
    return {
      query: typeof query === "string" ? query : "",
      results: Array.isArray(outcome)
        ? urlsOf(outcome)
        : urlsOf(fieldOf(fieldOf(outcome, "action") ?? action, "sources")),
      // Citations belong to the answer, not to one search: they go with its last.
      cited: index === calls.length - 1 ? cited : [],
    };
  });
};

const requestedOf = (input: BrainInput): Effect.Effect<ModelRef | undefined, BrainError> => {
  if (input.model === undefined) return Effect.succeed(undefined);
  const parsed = parseModelRef(input.model);
  // Not the owner's to fix and not worth a retry: the host sent something that names no model.
  return Option.isNone(parsed)
    ? Effect.fail(new BrainError({ failure: "fatal", detail: "malformed model reference" }))
    : Effect.succeed(parsed.value);
};

const makeRun =
  ({ settings, models, http }: Deps) =>
  (input: BrainInput): Effect.Effect<BrainResult, BrainError> =>
    Effect.gen(function* () {
      const { limits } = input;
      const maxOutputTokens = settings.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

      const requested = yield* requestedOf(input);
      const resolved = yield* resolveFor(models, input.owner, requested, input.role).pipe(
        Effect.mapError((error) => new BrainError({ failure: "budget", detail: error.message })),
      );
      const { provider } = resolved;
      const answeredBy = encodeModelRef(resolved);
      const adapter = ADAPTERS[provider];
      const attributes = { "bot.provider": provider, "bot.model": resolved.model };
      yield* Effect.annotateCurrentSpan(attributes);
      const model = yield* adapter
        .languageModel({
          model: resolved.model,
          apiKey: resolved.apiKey,
          baseUrl: settings.baseUrls?.[provider],
        })
        .pipe(Effect.provideService(HttpClient.HttpClient, http));

      let usage: Usage = ZERO_USAGE;
      let modelCalls = 0;
      let lastText = "";
      let finished: typeof FinishArgs.Type | undefined;
      let storeFailure: StoreError | undefined;
      const used: Array<string> = [];
      // Tools that failed in the model's current answer: a finish beside them is premature.
      let failedInAnswer: Array<string> = [];

      const handlerOf = (tool: BotTool) => (args: unknown) =>
        Effect.gen(function* () {
          if (storeFailure !== undefined) return yield* Effect.fail(STORE_FAILURE_RESULT);
          used.push(tool.name);
          return yield* tool.execute(args).pipe(
            // An `undefined` result has no JSON form to hand back to the model.
            Effect.map((result) => result ?? null),
            Effect.catchTag("bot/ToolError", (error) => {
              failedInAnswer.push(tool.name);
              return Effect.fail({ error: error.reason });
            }),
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
      const finish = (args: unknown) =>
        Effect.gen(function* () {
          const parsed = decodeFinish(args);
          if (Option.isNone(parsed)) return yield* Effect.fail(FINISH_REJECTED);
          if (failedInAnswer.length > 0)
            return yield* Effect.fail({
              error: `Not finished: ${[...new Set(failedInAnswer)].join(", ")} failed in this same answer. Read its result, then call ${FINISH_TOOL} with text that matches what happened.`,
            });
          finished = parsed.value;
          return FINISH_ACK;
        });
      // A tool the provider can run itself is handed to it instead of declared; one it cannot is
      // declared as usual unless it exists only natively.
      const native = adapter.webSearch === undefined ? undefined : nativeOf(input.tools);
      const offered = input.tools.filter(
        (tool) => tool !== native && !(tool.native?.only === true && native === undefined),
      );
      // Deferred tools are named in the system prompt and declared once the model loads them.
      const later = offered.filter((tool) => tool.deferred === true);
      const loaded: Array<BotTool> = [];
      const load: BotTool | undefined =
        later.length === 0
          ? undefined
          : {
              name: LOAD_TOOLS,
              description: LOAD_TOOLS_DESCRIPTION,
              parameters: {
                type: "object",
                properties: { names: { type: "array", items: { type: "string" }, minItems: 1 } },
                required: ["names"],
                additionalProperties: false,
              },
              execute: (args) =>
                Effect.gen(function* () {
                  const names = decodeLoad(args);
                  if (Option.isNone(names))
                    return yield* new ToolError({ reason: "expected { names: string[] }" });
                  const unknown = names.value.names.filter(
                    (name) => !offered.some((tool) => tool.name === name),
                  );
                  if (unknown.length > 0)
                    return yield* new ToolError({
                      reason: `no such tool: ${unknown.join(", ")}. Loadable: ${later.map((tool) => tool.name).join(", ")}`,
                    });
                  for (const tool of later)
                    if (names.value.names.includes(tool.name) && !loaded.includes(tool))
                      loaded.push(tool);
                  return { loaded: names.value.names };
                }),
            };
      const eager = [
        ...offered.filter((tool) => tool.deferred !== true),
        ...(load === undefined ? [] : [load]),
      ];
      // A provider tool needs no handler; typed as a declared one so the toolkit asks for no services.
      const handle = (
        tools: ReadonlyArray<BotTool>,
        provided: ReadonlyArray<ReturnType<typeof declare>> = [],
      ) =>
        Effect.gen(function* () {
          const toolkit = Toolkit.make(...[...tools, FINISH].map(declare), ...provided);
          const handlers = yield* toolkit.toHandlers({
            ...Object.fromEntries(tools.map((tool) => [tool.name, handlerOf(tool)])),
            [FINISH_TOOL]: finish,
          });
          return yield* Effect.provide(toolkit, handlers);
        });
      const searching =
        native?.native === undefined || adapter.webSearch === undefined
          ? undefined
          : adapter.webSearch(native.native.maxUses);
      // Rebuilt only when a load added tools, so most rounds reuse the same toolkit.
      type Handled = Effect.Success<ReturnType<typeof handle>>;
      let built: { count: number; plain: Handled; searching: Handled } | undefined;
      const toolkits = Effect.gen(function* () {
        if (built?.count === loaded.length) return built;
        const declared = [...eager, ...loaded];
        const plain = yield* handle(declared);
        built = {
          count: loaded.length,
          plain,
          searching:
            searching === undefined
              ? plain
              : yield* handle(declared, [searching as unknown as ReturnType<typeof declare>]),
        };
        return built;
      });
      const handled = (yield* toolkits).plain;
      // Off once the run's searches are spent: the kernel refuses the report of one more.
      let nativeOpen = searching !== undefined;
      const forcesFinish = adapter.finishDemand(resolved.model) === "forced";
      const demanding = forcesFinish ? handled : yield* handle([]);

      /** Tells the kernel of each search the provider ran, as calls of the native tool. */
      const report = (content: ReadonlyArray<Response.AnyPart>) =>
        Effect.gen(function* () {
          if (native === undefined || searching === undefined) return;
          for (const search of nativeSearches(content, searching.name)) {
            const reported = yield* Effect.result(native.execute({ native: true, ...search }));
            if (reported._tag === "Failure") {
              if (reported.failure._tag === "bot/StoreError") storeFailure = reported.failure;
              nativeOpen = false;
            }
          }
        });

      // What the consumer holds of the answer: the deltas emitted since the last reset.
      let shown = "";
      /** Brings the consumer to `text`, starting over when it is not a continuation. */
      const show = (text: string) =>
        Effect.gen(function* () {
          if (!text.startsWith(shown)) {
            shown = "";
            yield* input.emit({ type: "text-reset" });
          }
          if (text.length === shown.length) return;
          const delta = text.slice(shown.length);
          shown = text;
          yield* input.emit({ type: "text-delta", delta });
        });

      const broken = () => new BrainError({ failure: "retryable", detail: BROKEN_REPLY, usage });

      const call = (prompt: Prompt.Prompt, demandFinish: boolean) =>
        Effect.gen(function* () {
          const current = yield* toolkits;
          const content: Array<Response.AnyPart> = [];
          let text = "";
          // The `finish` call the model is writing, with its arguments so far.
          let writing: { readonly id: string; args: string } | undefined;
          yield* model
            .streamText({
              prompt,
              toolkit: demandFinish ? demanding : nativeOpen ? current.searching : current.plain,
              // One at a time: the kernel counts and caps tool calls as they happen.
              concurrency: 1,
              toolChoice: demandFinish && forcesFinish ? { tool: FINISH_TOOL } : "auto",
            })
            .pipe(
              Stream.mapError((error) =>
                // A reply that turns unreadable after it began broke off; Anthropic's own error
                // event is unreadable to the library when it carries no request id.
                content.length > 0 && error.reason._tag === "InvalidResponseError"
                  ? broken()
                  : toBrainError(error, usage, adapter.diagnose, resolved.model),
              ),
              Stream.runForEach((part: Response.AnyPart) => {
                content.push(part);
                switch (part.type) {
                  case "text-delta":
                    text += part.delta;
                    return Effect.void;
                  case "tool-params-start":
                    if (part.name === FINISH_TOOL && !part.providerExecuted)
                      writing = { id: part.id, args: "" };
                    return Effect.void;
                  case "tool-params-delta":
                    if (writing?.id !== part.id) return Effect.void;
                    writing.args += part.delta;
                    return show(streamedText(writing.args));
                  // A provider that fails after it began answering says so in the stream.
                  case "error":
                    return Effect.fail(broken());
                  default:
                    return Effect.void;
                }
              }),
            );
          const end = content.find((part) => part.type === "finish");
          if (end === undefined) return yield* broken();
          return {
            content,
            text,
            usage: end.usage,
            calledTools: content.some((part) => part.type === "tool-call"),
          };
        }).pipe(
          adapter.withMaxTokens(Math.min(maxOutputTokens, limits.maxTokens - totalTokens(usage))),
          // With tracing off this span records nothing; it is the current span the library's
          // stream annotates, which would otherwise be ours.
          Effect.withSpan("bot.brain.model-stream"),
          // The library's spans end with its error, which quotes the upstream body and the
          // request URL, and its HTTP span records every header. Ours is allow-listed instead.
          Effect.withTracerEnabled(false),
          Effect.tap((response) =>
            Effect.annotateCurrentSpan({
              "bot.input_tokens": response.usage.inputTokens.total ?? 0,
              "bot.output_tokens": response.usage.outputTokens.total ?? 0,
            }),
          ),
          Effect.withSpan("bot.brain.model-call", {
            kind: "client",
            attributes: {
              ...attributes,
              "bot.run": input.runId,
              "bot.model_call": modelCalls + 1,
            },
          }),
        );

      const done = (text: string, summary: string, topic?: string) =>
        Effect.gen(function* () {
          const named = topic?.trim() ? { topic: topic.trim() } : {};
          // The text went out as the model wrote it; this sends only what that left unsaid.
          yield* show(text);
          if (text === "") return { usage, summary, model: answeredBy, ...named };
          return { text, usage, summary, model: answeredBy, ...named };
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
        {
          role: "system",
          content: systemPrompt(
            later.length === 0 ? input.picture : [...input.picture, moreToolsSection(later)],
          ),
          // A run asks the model once per tool round with the same tools and system prompt;
          // Anthropic bills what it has cached at a tenth. Other providers ignore the mark.
          options: { anthropic: { cacheControl: { type: "ephemeral" } } },
        },
        { role: "user", content: input.trigger.instruction },
      ]);
      let demanded = false;

      while (true) {
        if (modelCalls >= limits.maxModelCalls)
          return yield* cutShort(`model call limit (${limits.maxModelCalls}) reached`);
        if (totalTokens(usage) >= limits.maxTokens)
          return yield* cutShort(`token limit (${limits.maxTokens}) reached`);

        failedInAnswer = [];
        const response = yield* call(prompt, demanded);
        modelCalls += 1;
        usage = add(usage, response.usage);
        if (response.text !== "") lastText = response.text;
        yield* report(response.content);

        if (storeFailure !== undefined)
          return yield* new BrainError({
            failure: "retryable",
            detail: `a tool could not reach the store (${storeFailure.op})`,
            usage,
          });
        if (finished !== undefined)
          return yield* done(finished.text, finished.summary, finished.topic);

        if (demanded) {
          yield* Effect.logWarning("bot run ended without a summary", { runId: input.runId });
          const said = lastText === "" ? "It said nothing." : `It said: ${excerpt(lastText)}`;
          return yield* done(lastText, `The run ended without writing a summary. ${said}`);
        }

        prompt = Prompt.concat(prompt, Prompt.fromResponseParts(response.content));
        if (response.calledTools) continue;
        demanded = true;
        prompt = Prompt.concat(prompt, Prompt.make(FINISH_DEMAND));
      }
    }).pipe(Effect.withSpan("bot.brain.run", { attributes: { "bot.run": input.runId } }));

/** The tool the run offers for its provider to serve natively, if any. */
const nativeOf = (tools: ReadonlyArray<BotTool>): BotTool | undefined =>
  tools.find((tool) => tool.native?.kind === "web_search");

/**
 * The model for this call: a pick wins; a chore run takes the owner's chore model and falls back to
 * the default when they set none.
 */
const resolveFor = (
  models: ModelSource["Service"],
  owner: string,
  requested: ModelRef | undefined,
  role: BrainInput["role"],
): Effect.Effect<ResolvedModel, ModelUnavailable> =>
  role !== "chore" || requested !== undefined
    ? models.resolve(owner, requested)
    : models.resolve(owner, undefined, "chore").pipe(
        Effect.catchIf(
          (error) => error.reason === "no-chore",
          () => models.resolve(owner, undefined),
        ),
      );

const CHORE_SYSTEM =
  "You do one small job for an assistant: follow the instruction about the text you are given and answer with the result only.";

const makeChore =
  ({ settings, models, http }: Deps) =>
  (input: ChoreInput): Effect.Effect<ChoreResult | undefined, BrainError> =>
    Effect.gen(function* () {
      const found = yield* models.resolve(input.owner, undefined, "chore").pipe(
        Effect.map((resolved): ResolvedModel | undefined => resolved),
        Effect.catchIf(
          (error) => error.reason === "no-chore",
          () => Effect.succeed(undefined),
        ),
        Effect.mapError((error) => new BrainError({ failure: "budget", detail: error.message })),
      );
      if (found === undefined) return undefined;
      const adapter: ProviderAdapter = ADAPTERS[found.provider];
      const model = yield* adapter
        .languageModel({
          model: found.model,
          apiKey: found.apiKey,
          baseUrl: settings.baseUrls?.[found.provider],
        })
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      const response = yield* model
        .generateText({
          prompt: Prompt.make([
            { role: "system", content: CHORE_SYSTEM },
            { role: "user", content: `${input.instruction}\n\n---\n${input.text}` },
          ]),
        })
        .pipe(
          adapter.withMaxTokens(input.maxOutputTokens),
          Effect.withTracerEnabled(false),
          Effect.mapError((error) =>
            toBrainError(error, ZERO_USAGE, adapter.diagnose, found.model),
          ),
          Effect.withSpan("bot.brain.chore", {
            kind: "client",
            attributes: { "bot.provider": found.provider, "bot.model": found.model },
          }),
        );
      return {
        text: response.text,
        usage: add(ZERO_USAGE, response.usage),
        model: encodeModelRef(found),
      };
    });

/**
 * A `Brain` on Effect AI's Anthropic, OpenAI and OpenRouter providers. Each run asks `ModelSource`
 * which model and key its owner gets and builds its own provider client, so no key outlives the
 * run or is shared between owners.
 */
export const effectAiBrainLayer = (
  settings: EffectAiBrainSettings = {},
): Layer.Layer<Brain, never, ModelSource | HttpClient.HttpClient> =>
  Layer.effect(
    Brain,
    Effect.gen(function* () {
      const models = yield* ModelSource;
      const http = yield* HttpClient.HttpClient;
      return Brain.of({
        run: makeRun({ settings, models, http }),
        chore: makeChore({ settings, models, http }),
      });
    }),
  );
