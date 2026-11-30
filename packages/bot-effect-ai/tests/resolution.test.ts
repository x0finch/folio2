import type { BrainError } from "@folio/bot";
import { Effect, Option, Redacted, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  encodeModelRef,
  type ModelUnavailable,
  type OwnerModels,
  parseModelRef,
  resolveModel,
} from "../src";
import { calls, type Fake, finishes, startFake } from "./fakes";
import {
  brainLayer,
  type InputOverrides,
  inputOf,
  KEYS,
  MODELS,
  OWNER,
  refOf,
  runBrain,
  tool,
} from "./rig";

describe("a model reference", () => {
  it.each([
    ["anthropic:claude-sonnet-4-5", { provider: "anthropic", model: "claude-sonnet-4-5" }],
    ["openai:gpt-5", { provider: "openai", model: "gpt-5" }],
    [
      "openrouter:anthropic/claude-sonnet-4.5",
      { provider: "openrouter", model: "anthropic/claude-sonnet-4.5" },
    ],
    [
      "openrouter:meta-llama/llama-3.3-70b-instruct:free",
      { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free" },
    ],
    [
      "openai:ft:gpt-4o-mini:acme::abc123",
      { provider: "openai", model: "ft:gpt-4o-mini:acme::abc123" },
    ],
  ] as const)("%s parses on its first colon and encodes back unchanged", (text, ref) => {
    expect(parseModelRef(text)).toEqual(Option.some(ref));
    expect(encodeModelRef(ref)).toBe(text);
  });

  it.each([
    "",
    "gpt-5",
    "anthropic:",
    ":claude-sonnet-4-5",
    "gemini:gemini-2.5-pro",
    "Anthropic:claude-sonnet-4-5",
    "anthropic: claude-sonnet-4-5",
    "anthropic/claude-sonnet-4.5",
  ])("%j is rejected, not guessed", (text) => {
    expect(parseModelRef(text)).toEqual(Option.none());
  });
});

describe("which model an owner's run gets", () => {
  const owned: OwnerModels = {
    keys: { anthropic: Redacted.make("sk-ant"), openrouter: Redacted.make("sk-or") },
    defaultModel: "anthropic:claude-default",
  };

  const resolved = (models: OwnerModels, requested?: string) =>
    Effect.runSync(
      resolveModel(
        models,
        requested === undefined ? undefined : Option.getOrThrow(parseModelRef(requested)),
      ).pipe(
        Effect.map(({ provider, model, apiKey }) => [provider, model, Redacted.value(apiKey)]),
        Effect.result,
      ),
    );

  const refusal = (models: OwnerModels, requested?: string): ModelUnavailable => {
    const outcome = resolved(models, requested);
    if (Result.isSuccess(outcome)) throw new Error("expected no model");
    return outcome.failure;
  };

  it("is the pick, with that provider's key", () => {
    expect(resolved(owned, "openrouter:vendor/model:free")).toEqual(
      Result.succeed(["openrouter", "vendor/model:free", "sk-or"]),
    );
  });

  it("is the default when nothing is picked", () => {
    expect(resolved(owned)).toEqual(Result.succeed(["anthropic", "claude-default", "sk-ant"]));
  });

  it("is refused, not swapped for the default, when the pick's provider has no key", () => {
    const error = refusal(owned, "openai:gpt-5");
    expect(error).toMatchObject({ reason: "no-key", provider: "openai" });
    expect(error.message).toBe(
      "no API key for openai; add one, or pick a model from another provider",
    );
  });

  it("is refused when the default's provider has no key any more", () => {
    expect(refusal({ ...owned, keys: {} })).toMatchObject({
      reason: "no-key",
      provider: "anthropic",
    });
  });

  it("is refused when no default is set", () => {
    const error = refusal({ keys: owned.keys });
    expect(error.reason).toBe("no-default");
    expect(error.message).toBe("no default model is set; choose one");
    expect(refusal({ keys: owned.keys, defaultModel: "anthropic:" }).reason).toBe("no-default");
  });

  it("is refused when the stored default names a provider nobody knows", () => {
    const error = refusal({ keys: owned.keys, defaultModel: "gemini:gemini-2.5-pro" });
    expect(error).toMatchObject({ reason: "unknown-provider", provider: "gemini" });
    expect(error.message).toBe('unknown model provider "gemini"; pick another model');
  });

  it("never puts a key in the refusal", () => {
    const error = refusal(owned, "openai:gpt-5");
    expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("sk-");
  });
});

describe("a brain serving three providers", () => {
  let anthropic: Fake;
  let openai: Fake;
  let openrouter: Fake;

  beforeEach(async () => {
    [anthropic, openai, openrouter] = await Promise.all([
      startFake("anthropic"),
      startFake("openai"),
      startFake("openrouter"),
    ]);
    for (const fake of [anthropic, openai, openrouter])
      fake.respondWith(() => finishes(`from ${fake.provider}`, "answered"));
  });

  afterEach(async () => {
    await Promise.all([anthropic.close(), openai.close(), openrouter.close()]);
  });

  const fakes = () => [anthropic, openai, openrouter];
  const outcome = (
    overrides: InputOverrides,
    owners?: Parameters<typeof brainLayer>[1],
  ): Promise<Result.Result<unknown, BrainError>> =>
    Effect.runPromise(
      runBrain(inputOf(overrides)).pipe(Effect.result, Effect.provide(brainLayer(fakes(), owners))),
    );
  const requestCounts = () => fakes().map((fake) => fake.requests.length);

  it("runs on the owner's default when nothing is picked", async () => {
    expect(await outcome({})).toMatchObject(
      Result.succeed({ text: "from anthropic", model: refOf("anthropic") }),
    );
    expect(requestCounts()).toEqual([1, 0, 0]);
    expect(anthropic.requests[0]).toMatchObject({ key: KEYS.anthropic, model: MODELS.anthropic });
  });

  it.each([
    "openai",
    "openrouter",
  ] as const)("runs on a picked %s model with that provider's key", async (provider) => {
    const picked = provider === "openai" ? openai : openrouter;
    expect(await outcome({ model: refOf(provider) })).toMatchObject(
      Result.succeed({ text: `from ${provider}`, model: refOf(provider) }),
    );
    expect(picked.requests).toHaveLength(1);
    expect(picked.requests[0]).toMatchObject({ key: KEYS[provider], model: MODELS[provider] });
    expect(anthropic.requests).toHaveLength(0);
  });

  it("pauses with something the owner can act on when the pick's provider has no key", async () => {
    const owners = {
      [OWNER]: { keys: { anthropic: KEYS.anthropic }, defaultModel: refOf("anthropic") },
    };
    const result = await outcome({ model: refOf("openai") }, owners);
    expect(result).toMatchObject(
      Result.fail({
        failure: "budget",
        detail: "no API key for openai; add one, or pick a model from another provider",
      }),
    );
    expect(requestCounts()).toEqual([0, 0, 0]);
  });

  it("pauses when the owner has no default and picked nothing", async () => {
    const owners = { [OWNER]: { keys: { anthropic: KEYS.anthropic } } };
    expect(await outcome({}, owners)).toMatchObject(
      Result.fail({ failure: "budget", detail: "no default model is set; choose one" }),
    );
    expect(await outcome({ owner: "nobody" }, owners)).toMatchObject(
      Result.fail({ failure: "budget" }),
    );
    expect(requestCounts()).toEqual([0, 0, 0]);
  });

  it("drops a message whose pick names no model, without calling anyone", async () => {
    const result = await outcome({ model: "gemini:gemini-2.5-pro" });
    expect(result).toMatchObject(
      Result.fail({ failure: "fatal", detail: "malformed model reference" }),
    );
    expect(requestCounts()).toEqual([0, 0, 0]);
  });

  it("serves two owners on different providers at once without crossing their keys", async () => {
    const owners = {
      alice: { keys: { anthropic: "sk-ant-alice" }, defaultModel: refOf("anthropic") },
      bob: { keys: { openrouter: "sk-or-bob" }, defaultModel: refOf("openrouter") },
    };
    for (const fake of fakes())
      fake.respondWith((request) =>
        request.toolResults.length === 0
          ? calls("whoami", {})
          : finishes(`${fake.provider} for ${request.toolResults[0]?.content}`, "answered"),
      );
    const runs = Array.from({ length: 12 }, (_, index) => {
      const owner = index % 2 === 0 ? "alice" : "bob";
      return runBrain(
        inputOf({
          owner,
          instruction: `I am ${owner}`,
          tools: [tool("whoami", () => Effect.succeed(owner))],
        }),
      );
    });
    const results = await Effect.runPromise(
      Effect.all(runs, { concurrency: "unbounded" }).pipe(
        Effect.provide(brainLayer(fakes(), owners)),
      ),
    );

    expect(results.map((result) => [result.text, result.model])).toEqual(
      Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0
          ? ["anthropic for alice", refOf("anthropic")]
          : ["openrouter for bob", refOf("openrouter")],
      ),
    );
    expect(requestCounts()).toEqual([12, 0, 12]);
    for (const request of anthropic.requests)
      expect(request).toMatchObject({ key: "sk-ant-alice", instruction: "I am alice" });
    for (const request of openrouter.requests)
      expect(request).toMatchObject({ key: "sk-or-bob", instruction: "I am bob" });
  });
});
