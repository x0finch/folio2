import { Brain, type BrainError, type BrainFailure, StoreError, ToolError } from "@folio/bot";
import { Effect, Fiber, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brainCause, PROVIDERS, type Provider } from "../src";
import { FINISH_TOOL, LOAD_TOOLS, MORE_TOOLS_TITLE } from "../src/constants";
import { calls, type Fake, finishes, HANG, type Reply, type Seen, says, startFake } from "./fakes";
import {
  brainLayer,
  capture,
  collectParts,
  type InputOverrides,
  inputOf,
  KEYS,
  MODELS,
  OWNER,
  type Owned,
  refOf,
  runBrain,
  shownText,
  tool,
} from "./rig";

type ErrorCase = readonly [
  status: number,
  code: string,
  message: string,
  kind: BrainFailure,
  body?: unknown,
];

interface Spec {
  /** What the second attempt at `finish` looks like on the wire. */
  readonly demand: (request: Seen | undefined) => void;
  readonly errors: ReadonlyArray<ErrorCase>;
  /** How this provider says the model does not exist or is not this key's to use. */
  readonly unknownModel: ReadonlyArray<ErrorCase>;
  /** A 200 that is no reply at all, and how the kernel is told. */
  readonly noReply: readonly [body: unknown, kind: BrainFailure];
  /** The header the key travels in. */
  readonly keyHeader: string;
}

const toolNames = (request: Seen | undefined) => request?.tools.map((declared) => declared.name);

const SPECS: Record<Provider, Spec> = {
  anthropic: {
    demand: (request) => {
      expect(request?.toolChoice).toEqual({ type: "auto" });
      expect(toolNames(request)).toEqual([FINISH_TOOL]);
    },
    errors: [
      [401, "authentication_error", "invalid x-api-key", "budget"],
      [403, "permission_error", "not allowed", "budget"],
      [402, "billing_error", "payment required", "budget"],
      [400, "invalid_request_error", "Your credit balance is too low to access the API.", "budget"],
      [429, "rate_limit_error", "slow down", "retryable"],
      [529, "overloaded_error", "overloaded", "retryable"],
      [500, "api_error", "internal", "retryable"],
      [408, "timeout_error", "request timed out", "retryable"],
      [400, "invalid_request_error", "messages: bad shape", "fatal"],
      [413, "request_too_large", "too large", "fatal"],
    ],
    unknownModel: [[404, "not_found_error", "model: claude-test-model", "budget"]],
    noReply: [{ content: [{ type: "tool_use" }] }, "fatal"],
    keyHeader: "x-api-key",
  },
  openai: {
    demand: (request) => {
      expect(request?.toolChoice).toEqual({ type: "function", name: FINISH_TOOL });
      expect(toolNames(request)).toEqual(["lookup", FINISH_TOOL]);
    },
    errors: [
      [401, "invalid_api_key", "Incorrect API key provided", "budget"],
      [403, "unsupported_country_region_territory", "not supported", "budget"],
      [429, "insufficient_quota", "You exceeded your current quota", "budget"],
      [429, "rate_limit_exceeded", "Rate limit reached", "retryable"],
      [500, "server_error", "The server had an error", "retryable"],
      [503, "overloaded", "The engine is currently overloaded", "retryable"],
      [408, "timeout", "request timed out", "retryable"],
      [400, "invalid_value", "Invalid value: input", "fatal"],
      [413, "request_too_large", "too large", "fatal"],
    ],
    unknownModel: [
      [404, "model_not_found", "The model `gpt-test-model` does not exist", "budget"],
      [403, "model_not_found", "Project does not have access to model", "budget"],
    ],
    noReply: [{ id: "resp_1", output: "nothing" }, "fatal"],
    keyHeader: "authorization",
  },
  openrouter: {
    demand: (request) => {
      expect(request?.toolChoice).toEqual({ type: "function", function: { name: FINISH_TOOL } });
      expect(toolNames(request)).toEqual(["lookup", FINISH_TOOL]);
    },
    errors: [
      [401, "", "No auth credentials found", "budget"],
      [402, "", "Insufficient credits", "budget"],
      [403, "", "Key limit exceeded", "budget"],
      [
        403,
        "",
        "Input was flagged",
        "fatal",
        {
          error: {
            code: 403,
            message: "Input was flagged",
            metadata: { reasons: ["violence"], flagged_input: "…", provider_name: "x" },
          },
        },
      ],
      [429, "", "Rate limit exceeded", "retryable"],
      [502, "", "The chosen model is down", "retryable"],
      [503, "", "No provider meets your routing requirements", "retryable"],
      [408, "", "Your request timed out", "retryable"],
      [400, "", "messages: bad shape", "fatal"],
      [413, "", "too large", "fatal"],
    ],
    unknownModel: [
      [404, "", "No endpoints found for vendor/test-model:free.", "budget"],
      [400, "", "vendor/test-model:free is not a valid model ID", "budget"],
    ],
    noReply: [{ error: { code: 502, message: "the upstream died mid-reply" } }, "retryable"],
    keyHeader: "authorization",
  },
};

describe.each(PROVIDERS)("the brain on %s", (provider) => {
  const spec = SPECS[provider];
  const MODEL = MODELS[provider];
  const OWNER_KEY = KEYS[provider];
  let fake: Fake;

  beforeEach(async () => {
    fake = await startFake(provider);
  });

  afterEach(async () => {
    await fake.close();
  });

  const run = (overrides?: InputOverrides) =>
    Effect.runPromise(runBrain(inputOf(overrides)).pipe(Effect.provide(brainLayer([fake]))));

  const failure = async (overrides?: InputOverrides): Promise<BrainError> => {
    const outcome = await Effect.runPromise(
      runBrain(inputOf(overrides)).pipe(Effect.result, Effect.provide(brainLayer([fake]))),
    );
    if (Result.isSuccess(outcome)) throw new Error("the run was expected to fail");
    return outcome.failure;
  };

  const failing = ([status, code, message, , body]: ErrorCase): Reply =>
    body === undefined ? fake.fails(status, code, message) : { status, body };

  const lookup = (seen: Array<unknown> = []) =>
    tool(
      "lookup",
      (args) =>
        Effect.sync(() => {
          seen.push(args);
          return { price: 42 };
        }),
      { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
    );

  describe("a run that uses a tool and finishes", () => {
    it("gives the model the picture, the instruction and the tools, and returns its text and summary", async () => {
      const seen: Array<unknown> = [];
      const emitted = collectParts();
      fake.script(
        calls("lookup", { symbol: "ETH" }, { input: 100, output: 10 }),
        finishes("ETH is at 42.", "Looked up ETH (42) and told the owner.", {
          input: 185,
          output: 20,
          cacheRead: 30,
          cacheWrite: 5,
        }),
      );

      const result = await run({
        picture: [
          { title: "What happened recently", body: "Nothing yet." },
          { title: "Your goals", body: "Watch ETH." },
        ],
        instruction: "The user wrote to you:\nHow is ETH?",
        tools: [lookup(seen)],
        emit: emitted.emit,
      });

      expect(result).toEqual({
        text: "ETH is at 42.",
        summary: "Looked up ETH (42) and told the owner.",
        usage: { inputTokens: 100 + 185, outputTokens: 10 + 20 },
        model: refOf(provider),
      });
      expect(shownText(emitted.parts)).toBe("ETH is at 42.");

      const [first, second] = fake.requests;
      expect(fake.requests).toHaveLength(2);
      expect(first?.key).toBe(OWNER_KEY);
      expect(first?.model).toBe(MODEL);
      expect(
        first?.system.startsWith(
          "## What happened recently\nNothing yet.\n\n## Your goals\nWatch ETH.",
        ),
      ).toBe(true);
      expect(first?.system).toContain(`\`${FINISH_TOOL}\``);
      // Every round of a run resends the tools and system prompt; the mark makes Anthropic cache them.
      if (provider === "anthropic")
        expect(first?.raw.system).toMatchObject([{ cache_control: { type: "ephemeral" } }]);
      expect(first?.instruction).toBe("The user wrote to you:\nHow is ETH?");
      expect(toolNames(first)).toEqual(["lookup", FINISH_TOOL]);
      expect(first?.tools[0]).toMatchObject({
        description: "the lookup tool",
        schema: {
          type: "object",
          properties: { symbol: { type: "string" } },
          required: ["symbol"],
        },
      });

      expect(seen).toEqual([{ symbol: "ETH" }]);
      expect(second?.toolResults).toMatchObject([
        { id: "call_fake_1_0", content: JSON.stringify({ price: 42 }) },
      ]);
    });

    it("passes on the topic the model names, and none when it names none", async () => {
      fake.script(
        calls("finish", { text: "42.", summary: "Told the price.", topic: " ETH price " }),
        finishes("Still 42.", "Told the price again."),
      );
      expect((await run()).topic).toBe("ETH price");
      expect(await run()).not.toHaveProperty("topic");
      expect(fake.requests[0]?.system).toContain("`topic`");
    });

    it("names a deferred tool without declaring it, and declares it once the model loads it", async () => {
      const seen: Array<unknown> = [];
      fake.script(
        calls(LOAD_TOOLS, { names: ["nope"] }),
        calls(LOAD_TOOLS, { names: ["lookup"] }),
        calls("lookup", { symbol: "ETH" }),
        finishes("ETH is at 42.", "Looked up ETH."),
      );
      const result = await run({ tools: [{ ...lookup(seen), deferred: true }] });
      expect(result.text).toBe("ETH is at 42.");
      expect(seen).toEqual([{ symbol: "ETH" }]);

      const [first, second, third, fourth] = fake.requests;
      expect(toolNames(first)).toEqual([LOAD_TOOLS, FINISH_TOOL]);
      expect(first?.system).toContain(`## ${MORE_TOOLS_TITLE}`);
      expect(first?.system).toContain("- lookup: the lookup tool");
      // A name it does not have is an error the model reads, with what it can load.
      expect(JSON.stringify(second?.toolResults)).toContain("no such tool: nope");
      expect(toolNames(second)).toEqual([LOAD_TOOLS, FINISH_TOOL]);
      expect(toolNames(third)).toEqual([LOAD_TOOLS, "lookup", FINISH_TOOL]);
      expect(toolNames(fourth)).toEqual([LOAD_TOOLS, "lookup", FINISH_TOOL]);
    });

    it("offers no loading when nothing is deferred", async () => {
      fake.script(finishes("Hi.", "Greeted."));
      await run({ tools: [lookup([])] });
      expect(toolNames(fake.requests[0])).toEqual(["lookup", FINISH_TOOL]);
      expect(fake.requests[0]?.system).not.toContain(MORE_TOOLS_TITLE);
    });

    it("says its text piece by piece while the model is still writing it, and never twice", async () => {
      const emitted = collectParts();
      // Five rockets in a row: wherever the pieces are cut, one cut falls inside a rocket.
      const text = 'ETH is at 42.\nYou said "sell" \\ I say hold 🚀🚀🚀🚀🚀 — café.';
      fake.script(
        calls(FINISH_TOOL, {
          topic: 'the "text": trap',
          text,
          summary: 'Told them to hold; "text":"not this".',
        }),
      );
      const result = await run({ emit: emitted.emit });

      expect(fake.requests[0]?.raw.stream).toBe(true);
      expect(result.text).toBe(text);
      expect(emitted.parts.length).toBeGreaterThan(3);
      expect(emitted.parts.every((part) => part.type === "text-delta")).toBe(true);
      expect(shownText(emitted.parts)).toBe(text);
      // No piece ends on half of the rocket: encoding throws on a lone surrogate.
      for (const part of emitted.parts)
        if (part.type === "text-delta") expect(() => encodeURIComponent(part.delta)).not.toThrow();
    });

    it("stays silent when the model finishes with empty text", async () => {
      const emitted = collectParts();
      fake.script(finishes("", "Nothing worth saying."));
      const result = await run({ emit: emitted.emit });
      expect(result.text).toBeUndefined();
      expect(result.summary).toBe("Nothing worth saying.");
      expect(result.model).toBe(refOf(provider));
      expect(emitted.parts).toEqual([]);
    });

    it("tells the model what was wrong with a malformed finish and lets it try again", async () => {
      fake.script(calls(FINISH_TOOL, { text: "hi" }), finishes("hi", "Greeted the owner."));
      const result = await run();
      expect(result).toMatchObject({ text: "hi", summary: "Greeted the owner." });
      expect(fake.requests[1]?.toolResults[0]?.content).toContain(`${FINISH_TOOL} needs text`);
    });
  });

  describe("a tool that fails", () => {
    it("is shown to the model as an error and the run goes on", async () => {
      fake.script(calls("broken", {}), finishes("Could not look.", "The broken tool failed."));
      const result = await run({
        tools: [
          tool("broken", () => Effect.fail(new ToolError({ reason: "the exchange is down" }))),
        ],
      });
      expect(result.summary).toBe("The broken tool failed.");
      const [shown] = fake.requests[1]?.toolResults ?? [];
      expect(shown?.content).toContain("the exchange is down");
      if (provider === "anthropic") expect(shown?.isError).toBe(true);
    });

    it("does not let the same answer finish as if it had worked: the model sees the failure first", async () => {
      const emitted = collectParts();
      fake.script(
        {
          calls: [
            { name: "broken", input: {} },
            { name: FINISH_TOOL, input: { text: "Done, alert set.", summary: "Set it." } },
          ],
        },
        finishes("I could not set it: the exchange is down.", "The broken tool failed."),
      );
      const result = await run({
        tools: [
          tool("broken", () => Effect.fail(new ToolError({ reason: "the exchange is down" }))),
        ],
        emit: emitted.emit,
      });
      expect(result.text).toBe("I could not set it: the exchange is down.");
      // The refused words were already on their way out: they are withdrawn before the real ones.
      const resets = emitted.parts.flatMap((part, index) =>
        part.type === "text-reset" ? [index] : [],
      );
      expect(resets).toHaveLength(1);
      expect(shownText(emitted.parts.slice(0, resets[0]))).toBe("Done, alert set.");
      expect(shownText(emitted.parts)).toBe("I could not set it: the exchange is down.");
      const [, refused] = fake.requests[1]?.toolResults ?? [];
      expect(refused?.content).toContain(
        "Not finished: broken failed in this same answer. Read its result",
      );
    });

    it("fails the whole run as retryable when the store is what failed", async () => {
      const later = vi.fn(() => Effect.succeed("never"));
      fake.script(
        {
          calls: [
            { name: "save", input: {} },
            { name: "later", input: {} },
          ],
          usage: { input: 70, output: 7 },
        },
        finishes("unreachable", "unreachable"),
      );
      const error = await failure({
        tools: [
          tool("save", () =>
            Effect.fail(new StoreError({ op: "commit", detail: "database is down" })),
          ),
          tool("later", later),
        ],
      });
      expect(error).toMatchObject({
        failure: "retryable",
        usage: { inputTokens: 70, outputTokens: 7 },
      });
      expect(error.detail).toContain("commit");
      expect(later).not.toHaveBeenCalled();
      expect(fake.requests).toHaveLength(1);
    });
  });

  describe("a model that never calls finish", () => {
    it("is asked once more, with finish as the only way to answer", async () => {
      fake.script(says("ETH is fine."), finishes("ETH is fine.", "Told the owner ETH is fine."));
      const result = await run({ tools: [lookup()] });
      expect(result).toMatchObject({
        text: "ETH is fine.",
        summary: "Told the owner ETH is fine.",
      });
      const [first, second] = fake.requests;
      expect(toolNames(first)).toEqual(["lookup", FINISH_TOOL]);
      spec.demand(second);
      expect(second?.transcript).toContain("You stopped without calling");
      expect(second?.transcript).toContain("ETH is fine.");
      expect(second?.turns).toBe((first?.turns ?? 0) + 2);
    });

    it("falls back to its plain text and a minimal summary when asking did not help", async () => {
      const emitted = collectParts();
      fake.script(says("ETH is fine."), says("I already told you."), finishes("late", "late"));
      const result = await run({ emit: emitted.emit });
      expect(result.text).toBe("I already told you.");
      expect(result.summary).toContain("without writing a summary");
      expect(result.summary).toContain("I already told you.");
      expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
      expect(result.model).toBe(refOf(provider));
      expect(emitted.parts).toEqual([{ type: "text-delta", delta: "I already told you." }]);
      expect(fake.requests).toHaveLength(2);
    });
  });

  describe("the limits of a run", () => {
    const endless = () => fake.respondWith(() => calls("lookup", { symbol: "ETH" }));

    it("ends at maxModelCalls with what it has and says so in the summary", async () => {
      endless();
      const result = await run({ tools: [lookup()], limits: { maxModelCalls: 3 } });
      expect(fake.requests).toHaveLength(3);
      expect(result.text).toBeUndefined();
      expect(result.summary).toContain("model call limit (3)");
      expect(result.summary).toContain("lookup");
      expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
    });

    it("keeps the model's last words when the limit cuts it off", async () => {
      fake.script({
        text: "Let me check ETH first.",
        calls: [{ name: "lookup", input: { symbol: "ETH" } }],
      });
      const result = await run({ tools: [lookup()], limits: { maxModelCalls: 1 } });
      expect(result.text).toBe("Let me check ETH first.");
      expect(result.summary).toContain("Let me check ETH first.");
    });

    it("ends at maxTokens, counted across the model calls", async () => {
      endless();
      const result = await run({ tools: [lookup()], limits: { maxTokens: 250 } });
      expect(fake.requests).toHaveLength(3);
      expect(result.summary).toContain("token limit (250)");
      expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
    });

    it("asks for no more output than the token limit has left", async () => {
      endless();
      await run({ tools: [lookup()], limits: { maxTokens: 250 } });
      expect(fake.requests.map((request) => request.maxTokens)).toEqual([250, 140, 30]);
    });

    it("asks for the configured cap when the token limit leaves more room", async () => {
      fake.script(finishes("hi", "Greeted the owner."));
      await Effect.runPromise(
        runBrain(inputOf()).pipe(
          Effect.provide(brainLayer([fake], undefined, { maxOutputTokens: 777 })),
        ),
      );
      expect(fake.requests[0]?.maxTokens).toBe(777);
    });

    it("does not make the extra call that demands finish once the limit is reached", async () => {
      fake.script(says("Done."), finishes("late", "late"));
      const result = await run({ limits: { maxModelCalls: 1 } });
      expect(fake.requests).toHaveLength(1);
      expect(result.text).toBe("Done.");
      expect(result.summary).toContain("model call limit (1)");
    });

    it("fails as fatal when the limits allow no model call at all", async () => {
      const error = await failure({ limits: { maxModelCalls: 0 } });
      expect(error.failure).toBe("fatal");
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe("how a provider failure is told to the kernel", () => {
    const SPENT = { input: 80, output: 8 };

    for (const errorCase of spec.errors) {
      const [status, code, message, kind] = errorCase;
      it(`${status} ${code} (${message}) is ${kind}`, async () => {
        fake.script(calls("lookup", { symbol: "ETH" }, SPENT), failing(errorCase));
        const error = await failure({ tools: [lookup()] });
        expect(error.failure).toBe(kind);
        expect(error.usage).toEqual({ inputTokens: 80, outputTokens: 8 });
        expect(error.detail).toContain(`HTTP ${status}`);
        expect(error.detail).not.toContain(message);
        expect(error.detail).not.toContain(MODEL);
        // Every provider failure reads back as a cause the owner can be told.
        expect(brainCause(error.message)).toBeDefined();
      });
    }

    it("reads a failure back as the cause the owner is told: down, key refused, or slowed", async () => {
      const cases = [
        [
          spec.errors.find(([status, , , kind]) => status >= 500 && kind === "retryable"),
          "unavailable",
        ],
        [spec.errors.find(([status]) => status === 401), "key-rejected"],
        [
          spec.errors.find(([status, , , kind]) => status === 429 && kind === "retryable"),
          "rate-limited",
        ],
      ] as const;
      for (const [errorCase, cause] of cases) {
        if (!errorCase) throw new Error(`no case for ${cause}`);
        fake.script(failing(errorCase));
        expect(brainCause((await failure()).message)).toBe(cause);
      }
      expect(brainCause("the run crashed")).toBeUndefined();
    });

    for (const errorCase of spec.unknownModel) {
      const [status, code, message] = errorCase;
      it(`${status} ${code} (${message}) pauses the bot and names the model to replace`, async () => {
        fake.script(calls("lookup", { symbol: "ETH" }, SPENT), failing(errorCase));
        const error = await failure({ tools: [lookup()] });
        expect(error.failure).toBe("budget");
        expect(error.usage).toEqual({ inputTokens: 80, outputTokens: 8 });
        expect(error.detail).toBe(
          `the model "${MODEL}" does not exist or this key cannot use it (HTTP ${status}); pick another model`,
        );
        expect(error.detail).not.toContain(message);
      });
    }

    it.each([
      ["reports an error", "error"],
      ["goes quiet", "cut"],
    ] as const)("a provider that %s halfway through its reply is retryable", async (_, breaks) => {
      fake.script(calls("lookup", { symbol: "ETH" }, SPENT), {
        ...finishes("ETH is at 42, as it has been all week.", "Told the owner the price."),
        breaks,
      });
      const error = await failure({ tools: [lookup()] });
      expect(error.failure).toBe("retryable");
      expect(error.usage).toEqual({ inputTokens: 80, outputTokens: 8 });
      expect(brainCause(error.message)).toBe("unavailable");
      expect(error.detail).not.toContain("Overloaded");
      expect(error.detail).not.toContain("died mid-reply");
      expect(fake.requests).toHaveLength(2);
    });

    it("an unreachable provider is retryable", async () => {
      await fake.close();
      const error = await failure();
      expect(error.failure).toBe("retryable");
      expect(error.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    });

    it(`a 200 that is no reply is ${spec.noReply[1]}`, async () => {
      fake.script({ status: 200, body: spec.noReply[0] });
      const error = await failure();
      expect(error.failure).toBe(spec.noReply[1]);
      expect(error.detail).not.toContain("upstream died");
    });
  });

  describe("stopping a run", () => {
    it("aborts the provider request in flight", async () => {
      fake.script(HANG);
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(runBrain(inputOf()));
          yield* Effect.promise(() => vi.waitFor(() => expect(fake.requests).toHaveLength(1)));
          expect(fake.requests[0]?.closedEarly).toBe(false);
          yield* Fiber.interrupt(fiber);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(fake.requests[0]?.closedEarly).toBe(true)),
          );
        }).pipe(Effect.provide(brainLayer([fake]))),
      );
    });
  });

  describe("many owners in one process", () => {
    it("each run uses its own owner's key, never another's", async () => {
      const keys = { alice: `${OWNER_KEY}-alice`, bob: `${OWNER_KEY}-bob` };
      const owned = (key: string): Owned => ({
        keys: { [provider]: key },
        defaultModel: refOf(provider),
      });
      const ownerOf = (key: unknown) => (key === keys.alice ? "alice" : "bob");
      fake.respondWith((request) =>
        request.toolResults.length === 0
          ? calls("whoami", {})
          : finishes(`for ${ownerOf(request.key)}`, "answered"),
      );
      const runs = Array.from({ length: 10 }, (_, index) => {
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
          Effect.provide(brainLayer([fake], { alice: owned(keys.alice), bob: owned(keys.bob) })),
        ),
      );

      expect(results.map((result) => result.text)).toEqual(
        Array.from({ length: 10 }, (_, index) => `for ${index % 2 === 0 ? "alice" : "bob"}`),
      );
      expect(fake.requests).toHaveLength(20);
      for (const request of fake.requests) {
        const owner = ownerOf(request.key);
        expect(Object.values(keys)).toContain(request.key);
        expect(request.instruction).toBe(`I am ${owner}`);
        for (const result of request.toolResults) expect(result.content).toContain(owner);
      }
    });
  });

  describe("red line: what may be recorded", () => {
    const INSTRUCTION = "The user wrote to you:\nmy seed phrase is hunter2";
    const UPSTREAM_MESSAGE = `invalid key: ${OWNER_KEY.slice(0, 10)}...cret`;

    const recorded = async (script: () => void, overrides?: InputOverrides) => {
      const captured = capture();
      script();
      const outcome = await Effect.runPromise(
        runBrain(inputOf({ instruction: INSTRUCTION, tools: [lookup()], ...overrides })).pipe(
          Effect.result,
          Effect.provide(brainLayer([fake])),
          Effect.provide(captured.layer),
        ),
      );
      const everything = `${captured.dump()} ${JSON.stringify(outcome)}`;
      return { captured, outcome, everything, lowered: everything.toLowerCase() };
    };

    const expectNoSecret = (everything: string) => {
      expect(everything).not.toContain(OWNER_KEY);
      expect(everything.toLowerCase()).not.toContain(spec.keyHeader);
      expect(everything).not.toContain("Bearer");
      expect(everything).not.toContain("hunter2");
      expect(everything).not.toContain(fake.origin);
    };

    it("a run that succeeds leaves no key, header or prompt in logs or spans", async () => {
      const { captured, everything } = await recorded(() =>
        fake.script(calls("lookup", { symbol: "ETH" }), says("plain"), says("plain again")),
      );
      expect(fake.requests[0]?.key).toBe(OWNER_KEY);
      expect(captured.logs.length).toBeGreaterThan(0);
      expectNoSecret(everything);
      const call = captured.spans.find((span) => span.name === "bot.brain.model-call");
      expect([...(call?.attributes ?? [])].toSorted()).toEqual([
        ["bot.input_tokens", 100],
        ["bot.model", MODEL],
        ["bot.model_call", 1],
        ["bot.output_tokens", 10],
        ["bot.provider", provider],
        ["bot.run", "run-1"],
      ]);
      const whole = captured.spans.find((span) => span.name === "bot.brain.run");
      expect([...(whole?.attributes ?? [])].toSorted()).toEqual([
        ["bot.model", MODEL],
        ["bot.provider", provider],
        ["bot.run", "run-1"],
      ]);
      expect(captured.spans.map((span) => span.name).toSorted()).toEqual([
        "bot.brain.model-call",
        "bot.brain.model-call",
        "bot.brain.model-call",
        "bot.brain.run",
        "bot.brain.tool",
      ]);
    });

    it.each([
      ["rejected", 401],
      ["refused", 400],
      ["missing-model", 404],
      ["overloaded", 503],
    ] as const)("a %s run leaves no key, header, prompt or upstream body anywhere", async (_, status) => {
      const { captured, outcome, everything } = await recorded(() =>
        fake.script(fake.fails(status, "some_error", UPSTREAM_MESSAGE)),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      expect(captured.spans.length).toBeGreaterThan(0);
      expectNoSecret(everything);
      expect(everything).not.toContain(UPSTREAM_MESSAGE);
    });

    it("an unreachable provider leaves no key or prompt anywhere", async () => {
      await fake.close();
      const { everything } = await recorded(() => undefined);
      expectNoSecret(everything);
    });
  });
});

describe("the output cap on OpenAI", () => {
  it("never asks for fewer tokens than the Responses API accepts", async () => {
    const fake = await startFake("openai");
    fake.respondWith(() => calls("noop", {}));
    await Effect.runPromise(
      runBrain(
        inputOf({
          tools: [tool("noop", () => Effect.succeed("ok"))],
          limits: { maxTokens: 225 },
        }),
      ).pipe(Effect.provide(brainLayer([fake]))),
    );
    expect(fake.requests.map((request) => request.maxTokens)).toEqual([225, 115, 16]);
    await fake.close();
  });
});

describe("a conversation sent to OpenAI", () => {
  it("is not kept in OpenAI's response store", async () => {
    const fake = await startFake("openai");
    fake.script(finishes("hi", "Greeted the owner."));
    await Effect.runPromise(runBrain(inputOf()).pipe(Effect.provide(brainLayer([fake]))));
    expect(fake.requests[0]?.path).toBe("/v1/responses");
    expect(fake.requests[0]?.raw.store).toBe(false);
    await fake.close();
  });
});

describe("Claude served through OpenRouter", () => {
  it("is offered finish alone, since it refuses a forced tool choice there too", async () => {
    const fake = await startFake("openrouter");
    const model = "openrouter:anthropic/claude-sonnet-4.5";
    fake.script(says("ETH is fine."), finishes("ETH is fine.", "Told the owner."));
    const result = await Effect.runPromise(
      runBrain(inputOf({ model, tools: [tool("lookup", () => Effect.succeed(1))] })).pipe(
        Effect.provide(brainLayer([fake])),
      ),
    );
    expect(result.model).toBe(model);
    const second = fake.requests[1];
    expect(second?.model).toBe("anthropic/claude-sonnet-4.5");
    expect(second?.toolChoice).toBe("auto");
    expect(toolNames(second)).toEqual([FINISH_TOOL]);
  });
});

describe("a web search the provider runs itself", () => {
  const SEARCH = "web_search";
  /** The run's search tool as a capability offers it: native where possible, counted by the kernel. */
  const searchTool = (seen: Array<unknown>, { only = false, room = 3 } = {}) => ({
    ...tool(
      SEARCH,
      (args) =>
        Effect.suspend(() => {
          if (seen.length >= room)
            return Effect.fail(new ToolError({ reason: "this run's searches are spent" }));
          seen.push(args);
          return Effect.succeed({ recorded: true });
        }),
      { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    ),
    native: { kind: "web_search" as const, maxUses: room, only },
  });
  const lookup = tool("lookup", () => Effect.succeed({ price: 42 }));
  const runOn = (fake: Fake, tools: ReadonlyArray<ReturnType<typeof tool>>) =>
    Effect.runPromise(runBrain(inputOf({ tools })).pipe(Effect.provide(brainLayer([fake]))));

  it("on Anthropic: its own tool replaces ours, capped, and each search reaches the kernel with its query and pages", async () => {
    const fake = await startFake("anthropic");
    const seen: Array<unknown> = [];
    fake.script(
      {
        extra: [
          {
            type: "server_tool_use",
            id: "srvtoolu_1",
            name: "web_search",
            input: { query: "bitcoin etf flows this week" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_1",
            content: [
              {
                type: "web_search_result",
                url: "https://news.example/etf",
                title: "ETF flows",
                encrypted_content: "e1",
                page_age: null,
              },
              {
                type: "web_search_result",
                url: "https://other.example/flows",
                title: "Flows",
                encrypted_content: "e2",
                page_age: null,
              },
            ],
          },
          {
            type: "text",
            text: "Inflows were large.",
            citations: [
              {
                type: "web_search_result_location",
                url: "https://news.example/etf",
                title: "ETF flows",
                encrypted_index: "i1",
                cited_text: "large inflows",
              },
            ],
          },
        ],
        calls: [{ name: "lookup", input: {} }],
      },
      finishes("Inflows were large.", "Searched for ETF flows."),
    );
    await runOn(fake, [searchTool(seen, { room: 2 }), lookup]);
    const tools = fake.requests[0]?.raw.tools as ReadonlyArray<Record<string, unknown>>;
    expect(tools.filter((declared) => declared.name === SEARCH)).toEqual([
      expect.objectContaining({ type: "web_search_20250305", max_uses: 2 }),
    ]);
    expect(seen).toEqual([
      {
        native: true,
        query: "bitcoin etf flows this week",
        results: ["https://news.example/etf", "https://other.example/flows"],
        cited: ["https://news.example/etf", "https://other.example/flows"],
      },
    ]);
    await fake.close();
  });

  it("stops offering it once the kernel refuses one more search", async () => {
    const fake = await startFake("anthropic");
    const searched = (id: string) => [
      { type: "server_tool_use", id, name: "web_search", input: { query: id } },
      { type: "web_search_tool_result", tool_use_id: id, content: [] },
    ];
    fake.script(
      { extra: searched("srvtoolu_1"), calls: [{ name: "lookup", input: {} }] },
      { extra: searched("srvtoolu_2"), calls: [{ name: "lookup", input: {} }] },
      finishes("Done.", "Searched twice."),
    );
    const seen: Array<unknown> = [];
    await runOn(fake, [searchTool(seen, { room: 1 }), lookup]);
    const offered = fake.requests.map((request) =>
      (request.raw.tools as ReadonlyArray<Record<string, unknown>>).some(
        (declared) => declared.name === SEARCH,
      ),
    );
    expect(offered).toEqual([true, true, false]);
    expect(seen).toHaveLength(1);
    await fake.close();
  });

  it("on OpenAI: its own tool, and the query and sources of each search reach the kernel", async () => {
    const fake = await startFake("openai");
    const seen: Array<unknown> = [];
    fake.script(
      {
        extra: [
          {
            id: "ws_1",
            type: "web_search_call",
            status: "completed",
            action: {
              type: "search",
              query: "eth staking yield",
              sources: [{ type: "url", url: "https://yield.example/eth" }],
            },
          },
        ],
        calls: [{ name: "lookup", input: {} }],
      },
      finishes("About 3%.", "Searched for the yield."),
    );
    await runOn(fake, [searchTool(seen), lookup]);
    const tools = fake.requests[0]?.raw.tools as ReadonlyArray<Record<string, unknown>>;
    expect(tools).toContainEqual(expect.objectContaining({ type: "web_search" }));
    expect(tools.some((declared) => declared.name === SEARCH)).toBe(false);
    expect(seen).toEqual([
      {
        native: true,
        query: "eth staking yield",
        results: ["https://yield.example/eth"],
        cited: [],
      },
    ]);
    await fake.close();
  });

  it("on OpenRouter, which has none: ours is a plain tool, or not offered when it exists only natively", async () => {
    const fake = await startFake("openrouter");
    fake.script(finishes("a", "b"), finishes("a", "b"));
    await runOn(fake, [searchTool([]), lookup]);
    await runOn(fake, [searchTool([], { only: true }), lookup]);
    expect(fake.requests.map(toolNames)).toEqual([
      [SEARCH, "lookup", FINISH_TOOL],
      ["lookup", FINISH_TOOL],
    ]);
    await fake.close();
  });
});

describe("the owner's model for chores", () => {
  const CHORE = "claude-small";
  const owners = (choreModel?: string): Record<string, Owned> => ({
    [OWNER]: {
      keys: { anthropic: KEYS.anthropic },
      defaultModel: refOf("anthropic"),
      ...(choreModel === undefined ? {} : { choreModel: `anthropic:${choreModel}` }),
    },
  });
  const chore = (fake: Fake, choreModel?: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const brain = yield* Brain;
        return yield* brain.chore?.({
          owner: OWNER,
          runId: "run-1",
          instruction: "Keep only the ETF figures.",
          text: "A long page. ETF inflow 12.",
          maxOutputTokens: 300,
        }) ?? Effect.succeed("no chore method");
      }).pipe(Effect.provide(brainLayer([fake], owners(choreModel)))),
    );

  it("does a chore on that model, with no tools, and says which model did it", async () => {
    const fake = await startFake("anthropic");
    fake.script(says("ETF inflow 12.", { input: 40, output: 5 }));
    const done = await chore(fake, CHORE);
    expect(done).toEqual({
      text: "ETF inflow 12.",
      usage: { inputTokens: 40, outputTokens: 5 },
      model: `anthropic:${CHORE}`,
    });
    expect(fake.requests[0]?.model).toBe(CHORE);
    expect(fake.requests[0]?.maxTokens).toBe(300);
    expect(fake.requests[0]?.tools).toEqual([]);
    expect(fake.requests[0]?.instruction).toContain("A long page. ETF inflow 12.");
    await fake.close();
  });

  it("does no chore without one, and a chore run then falls back to the default model", async () => {
    const fake = await startFake("anthropic");
    expect(await chore(fake)).toBeUndefined();
    expect(fake.requests).toHaveLength(0);
    fake.script(finishes("", "Tidied."), finishes("", "Tidied."));
    const runAs = (choreModel?: string) =>
      Effect.runPromise(
        runBrain(inputOf({ role: "chore" })).pipe(
          Effect.provide(brainLayer([fake], owners(choreModel))),
        ),
      );
    expect((await runAs()).model).toBe(refOf("anthropic"));
    expect((await runAs(CHORE)).model).toBe(`anthropic:${CHORE}`);
    expect(fake.requests.map((request) => request.model)).toEqual([MODELS.anthropic, CHORE]);
    await fake.close();
  });
});
