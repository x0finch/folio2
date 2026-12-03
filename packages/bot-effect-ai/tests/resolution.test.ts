import type { BrainError } from "@folio/bot";
import { MESSAGE, makeBot, WAKE } from "@folio/bot";
import { conversation, schedule } from "@folio/bot/capabilities";
import {
  makeMemoryStore,
  makeRecordingTransport,
  memoryStoreLayer,
  recordingTransportLayer,
} from "@folio/bot/testing";
import { Effect, Layer, Logger, Option, Redacted, Result } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  encodeModelRef,
  type ModelUnavailable,
  type OwnerModels,
  parseModelRef,
  resolveModel,
} from "../src";
import { calls, type Fake, finishes, type Seen, startFake } from "./fakes";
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

describe("a brain run through the kernel", () => {
  const MINUTE = 60_000;
  const RECENT = "## What happened recently";

  let anthropic: Fake;
  let openrouter: Fake;

  beforeEach(async () => {
    [anthropic, openrouter] = await Promise.all([startFake("anthropic"), startFake("openrouter")]);
  });

  afterEach(async () => {
    await Promise.all([anthropic.close(), openrouter.close()]);
  });

  const recentOf = (request: Seen | undefined): string => {
    const system = request?.system ?? "";
    const start = system.indexOf(RECENT);
    const end = system.indexOf("\n\n## ", start + RECENT.length);
    return system.slice(start, end);
  };

  /** A real bot whose owner has keys for Anthropic and OpenRouter, and Anthropic as the default. */
  const rig = () => {
    const store = makeMemoryStore();
    const transport = makeRecordingTransport();
    const layer = Layer.mergeAll(
      memoryStoreLayer(store),
      recordingTransportLayer(transport),
      brainLayer([anthropic, openrouter]),
      Logger.layer([]),
      TestClock.layer(),
    );
    return { store, transport, layer };
  };

  it("a bot on this brain introduces itself, answers its owner, and wakes when it said it would", () => {
    const { store, transport, layer } = rig();
    const fake = anthropic;

    return Effect.runPromise(
      Effect.gen(function* () {
        const bot = yield* makeBot({ owner: OWNER, capabilities: [conversation(), schedule()] });

        fake.script(finishes("Hello, I am your portfolio bot.", "Introduced myself to my owner."));
        yield* bot.drain;
        expect(transport.delivered()).toMatchObject([
          { text: "Hello, I am your portfolio bot.", reply: false },
        ]);
        expect(fake.requests[0]?.instruction).toContain("This is your first run.");

        fake.script(
          calls("wake_me", { in_minutes: 30, note: "check the ETH long again" }),
          finishes(
            "ETH is fine. I will look again in 30 minutes.",
            "Owner asked about ETH; I said it is fine and set a wake-up.",
          ),
        );
        yield* bot.receive({ id: "m1", provenance: "owner", text: "How is ETH?" });
        yield* bot.drain;
        expect(fake.requests).toHaveLength(3);
        expect(fake.requests[1]?.instruction).toContain("How is ETH?");
        expect(recentOf(fake.requests[1])).toContain("Introduced myself to my owner.");
        expect(fake.requests[2]?.toolResults).toMatchObject([{ isError: false }]);
        expect(transport.delivered().at(-1)).toMatchObject({
          text: "ETH is fine. I will look again in 30 minutes.",
          reply: true,
        });
        const wakes = yield* store.events(OWNER, { status: "pending", kind: WAKE });
        expect(wakes.map((wake) => wake.dueAt)).toContain(30 * MINUTE);

        yield* TestClock.adjust(29 * MINUTE);
        yield* bot.drain;
        expect(fake.requests).toHaveLength(3);

        fake.script(finishes("", "Woke up and checked the ETH long; nothing changed."));
        yield* TestClock.adjust(MINUTE);
        yield* bot.drain;
        expect(fake.requests).toHaveLength(4);
        expect(fake.requests[3]?.instruction).toContain("check the ETH long again");
        expect(recentOf(fake.requests[3])).toContain("Introduced myself to my owner.");
        expect(recentOf(fake.requests[3])).toContain(
          "Owner asked about ETH; I said it is fine and set a wake-up.",
        );
        expect(transport.delivered()).toHaveLength(2);

        const runs = (yield* store.runs(OWNER, 10)).toReversed();
        expect(runs.map((run) => [run.kind, run.status, run.summary])).toEqual([
          ["first-run", "ok", "Introduced myself to my owner."],
          ["message", "ok", "Owner asked about ETH; I said it is fine and set a wake-up."],
          ["wake", "ok", "Woke up and checked the ETH long; nothing changed."],
        ]);
        expect(runs.map((run) => run.usage)).toEqual([
          { inputTokens: 100, outputTokens: 10 },
          { inputTokens: 200, outputTokens: 20 },
          { inputTokens: 100, outputTokens: 10 },
        ]);
        expect(runs.map((run) => run.model)).toEqual(Array(3).fill(refOf("anthropic")));
        expect(runs[1]?.toolCalls).toEqual([
          {
            name: "wake_me",
            ok: true,
            args: JSON.stringify({ in_minutes: 30, note: "check the ETH long again" }),
            result: JSON.stringify({
              id: "t1",
              due_at: "Thu 1 Jan 1970, 00:30 (UTC)",
              note: "check the ETH long again",
              moved_to_minimum: false,
              message: "You will wake at Thu 1 Jan 1970, 00:30 (UTC).",
            }),
          },
        ]);
        expect(openrouter.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("answers on the model its owner picked for the conversation, and wakes on the default", () => {
    const { store, transport, layer } = rig();

    return Effect.runPromise(
      Effect.gen(function* () {
        const bot = yield* makeBot({ owner: OWNER, capabilities: [conversation(), schedule()] });

        anthropic.script(finishes("Hello.", "Introduced myself to my owner."));
        yield* bot.drain;
        expect(anthropic.requests).toHaveLength(1);

        openrouter.script(
          calls("wake_me", { in_minutes: 30, note: "check the ETH long again" }),
          finishes("ETH is fine.", "Owner asked about ETH on a model they picked; set a wake-up."),
        );
        yield* bot.receive({
          id: "m1",
          provenance: "owner",
          text: "How is ETH?",
          model: refOf("openrouter"),
        });
        yield* bot.drain;
        expect(openrouter.requests).toHaveLength(2);
        expect(anthropic.requests).toHaveLength(1);
        expect(openrouter.requests[0]).toMatchObject({
          key: KEYS.openrouter,
          model: MODELS.openrouter,
        });
        expect(openrouter.requests[0]?.instruction).toContain("How is ETH?");
        expect(recentOf(openrouter.requests[0])).toContain("Introduced myself to my owner.");
        expect(transport.delivered().at(-1)).toMatchObject({ text: "ETH is fine.", reply: true });

        anthropic.script(finishes("", "Woke up and checked the ETH long; nothing changed."));
        yield* TestClock.adjust(30 * MINUTE);
        yield* bot.drain;
        expect(openrouter.requests).toHaveLength(2);
        expect(anthropic.requests).toHaveLength(2);
        expect(anthropic.requests[1]).toMatchObject({
          key: KEYS.anthropic,
          model: MODELS.anthropic,
        });
        expect(anthropic.requests[1]?.instruction).toContain("check the ETH long again");
        expect(recentOf(anthropic.requests[1])).toContain(
          "Owner asked about ETH on a model they picked; set a wake-up.",
        );

        const runs = (yield* store.runs(OWNER, 10)).toReversed();
        expect(runs.map((run) => [run.kind, run.status, run.model])).toEqual([
          ["first-run", "ok", refOf("anthropic")],
          [MESSAGE, "ok", refOf("openrouter")],
          [WAKE, "ok", refOf("anthropic")],
        ]);
        expect((yield* bot.timeline(10)).map((entry) => entry.model)).toEqual([
          refOf("anthropic"),
          refOf("openrouter"),
          refOf("anthropic"),
        ]);
      }).pipe(Effect.provide(layer)),
    );
  });
});
