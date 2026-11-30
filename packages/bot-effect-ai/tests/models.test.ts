import { Effect, Fiber, Redacted, Result } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkKey,
  listAllModels,
  listModels,
  type ModelListError,
  PROVIDERS,
  type Provider,
} from "../src";
import { MODEL_LIST_TIMEOUT_MS } from "../src/constants";
import { type Fake, HANG, type Reply, startFake } from "./fakes";
import { capture, KEYS, settingsFor } from "./rig";

const ok = (body: unknown): Reply => ({ status: 200, body });
const key = (provider: Provider) => Redacted.make(KEYS[provider]);

const ANTHROPIC_MODELS = [
  {
    type: "model",
    id: "claude-opus-5-5",
    display_name: "Claude Opus 5.5",
    created_at: "2026-09-21T00:00:00Z",
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
  },
  {
    type: "model",
    id: "claude-haiku-4-5-20251001",
    display_name: "Claude Haiku 4.5",
    created_at: "2025-10-01T00:00:00Z",
    max_input_tokens: null,
  },
  { type: "model", id: "claude-nameless", created_at: "2026-01-01T00:00:00Z" },
  {
    type: "model",
    id: "claude-sonnet-5-5",
    display_name: "Claude Sonnet 5.5",
    created_at: "2026-10-01T00:00:00Z",
    max_input_tokens: 1_000_000,
  },
];

const openAiModel = (id: string, created: number) => ({
  id,
  object: "model",
  created,
  owned_by: "openai",
});

const OPENAI_MODELS = [
  openAiModel("gpt-4.1-mini-2025-04-14", 300),
  openAiModel("gpt-5", 500),
  openAiModel("o4-mini", 400),
  openAiModel("gpt-5.1-codex-max", 600),
  openAiModel("gpt-4o", 200),
  openAiModel("gpt-4-turbo", 100),
  openAiModel("ft:gpt-4o-mini:acme::abc123", 50),
  openAiModel("text-embedding-3-small", 900),
  openAiModel("gpt-4o-audio-preview", 900),
  openAiModel("gpt-4o-mini-tts", 900),
  openAiModel("gpt-4o-transcribe", 900),
  openAiModel("gpt-image-1", 900),
  openAiModel("dall-e-3", 900),
  openAiModel("omni-moderation-latest", 900),
  openAiModel("gpt-realtime", 900),
  openAiModel("gpt-4o-realtime-preview", 900),
  openAiModel("gpt-3.5-turbo-instruct", 900),
  openAiModel("davinci-002", 900),
  openAiModel("babbage-002", 900),
  openAiModel("whisper-1", 900),
  openAiModel("tts-1-hd", 900),
  openAiModel("gpt-4o-search-preview", 900),
  openAiModel("o3-deep-research", 900),
  openAiModel("o1-mini", 900),
  openAiModel("chatgpt-4o-latest", 900),
  openAiModel("sora-2", 900),
  { object: "model", created: 950 },
];

const openRouterModel = (
  id: string,
  name: string,
  created: number,
  supported: ReadonlyArray<string>,
  pricing: unknown = { prompt: "0.000003", completion: "0.000015", request: "0" },
) => ({
  id,
  canonical_slug: id,
  name,
  created,
  context_length: 200_000,
  pricing,
  supported_parameters: supported,
});

const OPENROUTER_MODELS = [
  openRouterModel("anthropic/claude-sonnet-4.5", "Anthropic: Claude Sonnet 4.5", 300, [
    "max_tokens",
    "tools",
    "tool_choice",
  ]),
  openRouterModel("vendor/no-tools", "Vendor: No Tools", 900, ["max_tokens", "temperature"]),
  openRouterModel(
    "meta-llama/llama-3.3-70b-instruct:free",
    "Meta: Llama 3.3 70B Instruct (free)",
    400,
    ["tools"],
    { prompt: "0", completion: "0" },
  ),
  openRouterModel("openrouter/auto", "Auto Router", 200, ["tools"], {
    prompt: "-1",
    completion: "-1",
  }),
  openRouterModel("openai/gpt-5-mini", "OpenAI: GPT-5 Mini", 500, ["tools"], {
    prompt: "0.00000025",
    completion: "0.000002",
  }),
  openRouterModel("vendor/odd-pricing", "Vendor: Odd Pricing", 100, ["tools"], "free"),
  { id: "vendor/no-name", created: 950, supported_parameters: ["tools"] },
  { id: "vendor/no-parameters", name: "Vendor: No Parameters", created: 950 },
  "not even an object",
];

const BODIES: Record<Provider, unknown> = {
  anthropic: { data: ANTHROPIC_MODELS, has_more: false, first_id: "a", last_id: "z" },
  openai: { object: "list", data: OPENAI_MODELS },
  openrouter: { data: OPENROUTER_MODELS },
};

let fakes: Record<Provider, Fake>;

beforeEach(async () => {
  const [anthropic, openai, openrouter] = await Promise.all(PROVIDERS.map(startFake));
  fakes = { anthropic, openai, openrouter } as Record<Provider, Fake>;
  for (const provider of PROVIDERS) fakes[provider].serve(() => ok(BODIES[provider]));
});

afterEach(async () => {
  await Promise.all(PROVIDERS.map((provider) => fakes[provider].close()));
});

const settings = () => settingsFor(Object.values(fakes));

const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(FetchHttpClient.layer)));

const list = (provider: Provider) => run(listModels(provider, key(provider), settings()));

const listFailure = async (provider: Provider): Promise<ModelListError> => {
  const outcome = await run(listModels(provider, key(provider), settings()).pipe(Effect.result));
  if (Result.isSuccess(outcome)) throw new Error("the list was expected to fail");
  return outcome.failure;
};

describe("the models a key can use", () => {
  it("lists Anthropic's models by their display names, newest first, with their context window", async () => {
    expect(await list("anthropic")).toEqual([
      {
        ref: "anthropic:claude-sonnet-5-5",
        provider: "anthropic",
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        contextLength: 1_000_000,
      },
      {
        ref: "anthropic:claude-opus-5-5",
        provider: "anthropic",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        contextLength: 1_000_000,
      },
      {
        ref: "anthropic:claude-haiku-4-5-20251001",
        provider: "anthropic",
        id: "claude-haiku-4-5-20251001",
        name: "Claude Haiku 4.5",
        contextLength: undefined,
      },
    ]);
    const [request] = fakes.anthropic.gets;
    expect(request?.path).toBe("/v1/models");
    expect(request?.key).toBe(KEYS.anthropic);
    expect(request?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(request?.query.get("limit")).toBe("1000");
    expect(request?.query.has("after_id")).toBe(false);
  });

  it("reads every page of Anthropic's list", async () => {
    fakes.anthropic.serve((request) =>
      request.query.get("after_id") === null
        ? ok({ data: ANTHROPIC_MODELS.slice(0, 2), has_more: true, last_id: "cursor-1" })
        : ok({ data: ANTHROPIC_MODELS.slice(2), has_more: false, last_id: "cursor-2" }),
    );
    expect((await list("anthropic")).map((model) => model.id)).toEqual([
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-4-5-20251001",
    ]);
    expect(fakes.anthropic.gets.map((request) => request.query.get("after_id"))).toEqual([
      null,
      "cursor-1",
    ]);
  });

  it("stops asking Anthropic for pages that never end", async () => {
    fakes.anthropic.serve(() =>
      ok({ data: ANTHROPIC_MODELS.slice(0, 1), has_more: true, last_id: "again" }),
    );
    await list("anthropic");
    expect(fakes.anthropic.gets).toHaveLength(5);
  });

  it("keeps OpenAI's chat models that call tools, named readably, and drops every other kind", async () => {
    expect((await list("openai")).map((model) => [model.ref, model.name])).toEqual([
      ["openai:gpt-5.1-codex-max", "GPT-5.1 Codex Max"],
      ["openai:gpt-5", "GPT-5"],
      ["openai:o4-mini", "o4-mini"],
      ["openai:gpt-4.1-mini-2025-04-14", "GPT-4.1 mini (2025-04-14)"],
      ["openai:gpt-4o", "GPT-4o"],
      ["openai:gpt-4-turbo", "GPT-4 Turbo"],
      ["openai:ft:gpt-4o-mini:acme::abc123", "ft:gpt-4o-mini:acme::abc123"],
    ]);
    const [request] = fakes.openai.gets;
    expect(request?.path).toBe("/v1/models");
    expect(request?.key).toBe(KEYS.openai);
    const [first] = await list("openai");
    expect(first).toEqual({
      ref: "openai:gpt-5.1-codex-max",
      provider: "openai",
      id: "gpt-5.1-codex-max",
      name: "GPT-5.1 Codex Max",
    });
  });

  it("keeps OpenRouter's models that support tools, with prices per million tokens", async () => {
    expect(await list("openrouter")).toEqual([
      {
        ref: "openrouter:openai/gpt-5-mini",
        provider: "openrouter",
        id: "openai/gpt-5-mini",
        name: "OpenAI: GPT-5 Mini",
        contextLength: 200_000,
        pricing: { input: 0.25, output: 2 },
      },
      {
        ref: "openrouter:meta-llama/llama-3.3-70b-instruct:free",
        provider: "openrouter",
        id: "meta-llama/llama-3.3-70b-instruct:free",
        name: "Meta: Llama 3.3 70B Instruct (free)",
        contextLength: 200_000,
        pricing: { input: 0, output: 0 },
      },
      {
        ref: "openrouter:anthropic/claude-sonnet-4.5",
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4.5",
        name: "Anthropic: Claude Sonnet 4.5",
        contextLength: 200_000,
        pricing: { input: 3, output: 15 },
      },
      {
        ref: "openrouter:openrouter/auto",
        provider: "openrouter",
        id: "openrouter/auto",
        name: "Auto Router",
        contextLength: 200_000,
        pricing: undefined,
      },
      {
        ref: "openrouter:vendor/odd-pricing",
        provider: "openrouter",
        id: "vendor/odd-pricing",
        name: "Vendor: Odd Pricing",
        contextLength: 200_000,
        pricing: undefined,
      },
    ]);
    const [request] = fakes.openrouter.gets;
    expect(request?.path).toBe("/api/v1/models");
    expect(request?.key).toBe(KEYS.openrouter);
    expect(request?.query.get("supported_parameters")).toBe("tools");
  });

  it("orders models released together by id, whatever order the provider sent", async () => {
    fakes.openai.serve(() =>
      ok({
        data: [openAiModel("gpt-5-nano", 7), openAiModel("gpt-5", 7), openAiModel("gpt-5-mini", 7)],
      }),
    );
    expect((await list("openai")).map((model) => model.name)).toEqual([
      "GPT-5",
      "GPT-5 mini",
      "GPT-5 nano",
    ]);
  });
});

describe("a list that cannot be read", () => {
  it.each([
    [401, { error: { message: "bad key" } }, "budget", "authentication failed (HTTP 401)"],
    [403, { error: { message: "no" } }, "budget", "authentication failed (HTTP 403)"],
    [402, { error: { message: "pay" } }, "budget", "out of credit (HTTP 402)"],
    [
      429,
      { error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" } },
      "budget",
      "quota exhausted (HTTP 429)",
    ],
    [
      429,
      { error: { message: "slow", code: "rate_limit_exceeded" } },
      "retryable",
      "rate limited (HTTP 429)",
    ],
    [429, "slow down", "retryable", "rate limited (HTTP 429)"],
    [408, { error: { message: "late" } }, "retryable", "provider unavailable (HTTP 408)"],
    [503, "<html>bad gateway</html>", "retryable", "provider unavailable (HTTP 503)"],
    [400, { error: { message: "what" } }, "fatal", "request rejected (HTTP 400)"],
    [200, "<html>not json</html>", "fatal", "unreadable provider response"],
    [200, { models: [] }, "fatal", "unreadable provider response"],
  ] as const)("%i %j is %s", async (status, body, failure, detail) => {
    for (const provider of PROVIDERS) {
      fakes[provider].serve(() => ({ status, body }));
      expect(await listFailure(provider)).toMatchObject({ provider, failure, detail });
    }
  });

  it("is retryable when the provider cannot be reached", async () => {
    await fakes.openai.close();
    const error = await listFailure("openai");
    expect(error).toMatchObject({ failure: "retryable", detail: "network error" });
    expect(error.message).toBe("openai models retryable: network error");
  });

  it("is given up on when the provider never answers", async () => {
    fakes.openrouter.serve(() => HANG);
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          listModels("openrouter", key("openrouter"), settings()).pipe(Effect.result),
        );
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(fakes.openrouter.gets).toHaveLength(1)),
        );
        yield* TestClock.adjust(MODEL_LIST_TIMEOUT_MS);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(TestClock.layer())),
    );
    expect(outcome).toMatchObject(Result.fail({ failure: "retryable", detail: "timed out" }));
  });
});

describe("every provider an owner has a key for", () => {
  it("is listed side by side, and one that is down does not hide the others", async () => {
    fakes.openai.serve(() => ({ status: 500, body: { error: { message: "boom" } } }));
    const all = await run(
      listAllModels(
        { anthropic: key("anthropic"), openai: key("openai"), openrouter: key("openrouter") },
        settings(),
      ),
    );
    expect(all).toMatchObject([
      { _tag: "Listed", provider: "anthropic" },
      {
        _tag: "Failed",
        provider: "openai",
        failure: "retryable",
        detail: "provider unavailable (HTTP 500)",
      },
      { _tag: "Listed", provider: "openrouter" },
    ]);
    expect(all.map((entry) => (entry._tag === "Listed" ? entry.models.length : 0))).toEqual([
      3, 0, 5,
    ]);
  });

  it("asks only the providers there is a key for", async () => {
    const all = await run(listAllModels({ openrouter: key("openrouter") }, settings()));
    expect(all.map((entry) => entry.provider)).toEqual(["openrouter"]);
    expect(fakes.anthropic.gets).toHaveLength(0);
    expect(fakes.openai.gets).toHaveLength(0);
    expect(await run(listAllModels({}, settings()))).toEqual([]);
  });
});

describe("checking a key", () => {
  const check = (provider: Provider) => run(checkKey(provider, key(provider), settings()));

  it.each([
    ["anthropic", "/v1/models"],
    ["openai", "/v1/models"],
    ["openrouter", "/api/v1/key"],
  ] as const)("says a good %s key works, with one request to %s", async (provider, path) => {
    fakes[provider].serve(() => ok({ data: {} }));
    expect(await check(provider)).toEqual({ ok: true });
    expect(fakes[provider].gets).toHaveLength(1);
    expect(fakes[provider].gets[0]).toMatchObject({ path, key: KEYS[provider] });
  });

  it("asks Anthropic for a single model, not the whole list", async () => {
    await check("anthropic");
    expect(fakes.anthropic.gets[0]?.query.get("limit")).toBe("1");
  });

  it.each(PROVIDERS)("says a bad %s key is the owner's to fix", async (provider) => {
    fakes[provider].serve(() => fakes[provider].fails(401, "invalid_api_key", "bad key"));
    expect(await check(provider)).toEqual({
      ok: false,
      failure: "budget",
      detail: "authentication failed (HTTP 401)",
    });
  });

  it.each(PROVIDERS)("says an unreachable %s is worth another try", async (provider) => {
    await fakes[provider].close();
    expect(await check(provider)).toEqual({
      ok: false,
      failure: "retryable",
      detail: "network error",
    });
  });
});

describe("red line: what listing and checking may record", () => {
  it.each(
    PROVIDERS,
  )("leaves no %s key, header or address in logs, spans or results", async (provider) => {
    const captured = capture();
    const results = await run(
      Effect.gen(function* () {
        const listed = yield* listAllModels({ [provider]: key(provider) }, settings());
        const checked = yield* checkKey(provider, key(provider), settings());
        fakes[provider].serve(() =>
          fakes[provider].fails(401, "invalid_api_key", `bad key ${KEYS[provider]}`),
        );
        const refused = yield* listModels(provider, key(provider), settings()).pipe(Effect.result);
        const recheck = yield* checkKey(provider, key(provider), settings());
        return [listed, checked, refused, recheck];
      }).pipe(Effect.provide(captured.layer)),
    );
    expect(fakes[provider].gets.every((request) => request.key === KEYS[provider])).toBe(true);
    const everything = `${captured.dump()} ${JSON.stringify(results)}`;
    expect(everything).not.toContain(KEYS[provider]);
    expect(everything.toLowerCase()).not.toContain("x-api-key");
    expect(everything.toLowerCase()).not.toContain("authorization");
    expect(everything).not.toContain(fakes[provider].origin);
    expect(captured.spans.map((span) => [span.name, [...span.attributes]])).toEqual([
      ["bot.models.list", [["bot.provider", provider]]],
      ["bot.models.check-key", [["bot.provider", provider]]],
      ["bot.models.list", [["bot.provider", provider]]],
      ["bot.models.check-key", [["bot.provider", provider]]],
    ]);
  });
});
