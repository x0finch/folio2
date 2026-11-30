import { type BrainError, StoreError, ToolError } from "@folio/bot";
import { Effect, Fiber, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FINISH_TOOL } from "../src/constants";
import {
  blocksOf,
  calls,
  type FakeAnthropic,
  fails,
  finishes,
  HANG,
  says,
  startFakeAnthropic,
  systemOf,
  toolResultsOf,
} from "./fake-anthropic";
import {
  brainLayer,
  capture,
  collectParts,
  type InputOverrides,
  inputOf,
  MODEL,
  OWNER_KEY,
  runBrain,
  tool,
} from "./rig";

let fake: FakeAnthropic;

beforeEach(async () => {
  fake = await startFakeAnthropic();
});

afterEach(async () => {
  await fake.close();
});

const run = (overrides?: InputOverrides) =>
  Effect.runPromise(runBrain(inputOf(overrides)).pipe(Effect.provide(brainLayer(fake))));

const failure = async (overrides?: InputOverrides): Promise<BrainError> => {
  const outcome = await Effect.runPromise(
    runBrain(inputOf(overrides)).pipe(Effect.result, Effect.provide(brainLayer(fake))),
  );
  if (Result.isSuccess(outcome)) throw new Error("the run was expected to fail");
  return outcome.failure;
};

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
      calls("lookup", { symbol: "ETH" }, { input_tokens: 100, output_tokens: 10 }),
      finishes("ETH is at 42.", "Looked up ETH (42) and told the owner.", {
        input_tokens: 150,
        output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 5,
      }),
    );

    const result = await run({
      picture: [
        { title: "What happened recently", body: "Nothing yet." },
        { title: "Your goals", body: "Watch ETH." },
      ],
      instruction: "Your owner wrote to you:\nHow is ETH?",
      tools: [lookup(seen)],
      emit: emitted.emit,
    });

    expect(result).toEqual({
      text: "ETH is at 42.",
      summary: "Looked up ETH (42) and told the owner.",
      usage: { inputTokens: 100 + 150 + 30 + 5, outputTokens: 10 + 20 },
    });
    expect(emitted.parts).toEqual([{ type: "text-delta", delta: "ETH is at 42." }]);

    const [first, second] = fake.requests;
    expect(fake.requests).toHaveLength(2);
    expect(first?.body.model).toBe(MODEL);
    const system = systemOf(first as NonNullable<typeof first>);
    expect(
      system.startsWith("## What happened recently\nNothing yet.\n\n## Your goals\nWatch ETH."),
    ).toBe(true);
    expect(system).toContain(`\`${FINISH_TOOL}\``);
    expect(first?.body.messages).toHaveLength(1);
    expect(first?.body.messages[0]?.role).toBe("user");
    expect(blocksOf(first?.body.messages[0])).toMatchObject([
      { type: "text", text: "Your owner wrote to you:\nHow is ETH?" },
    ]);
    expect(first?.body.tools?.map((declared) => declared.name)).toEqual(["lookup", FINISH_TOOL]);
    expect(first?.body.tools?.[0]).toMatchObject({
      description: "the lookup tool",
      input_schema: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    });

    expect(seen).toEqual([{ symbol: "ETH" }]);
    expect(toolResultsOf(second)).toMatchObject([
      { tool_use_id: "toolu_fake_1_0", is_error: false, content: JSON.stringify({ price: 42 }) },
    ]);
  });

  it("stays silent when the model finishes with empty text", async () => {
    const emitted = collectParts();
    fake.script(finishes("", "Nothing worth saying."));
    const result = await run({ emit: emitted.emit });
    expect(result.text).toBeUndefined();
    expect(result.summary).toBe("Nothing worth saying.");
    expect(emitted.parts).toEqual([]);
  });

  it("tells the model what was wrong with a malformed finish and lets it try again", async () => {
    fake.script(calls(FINISH_TOOL, { text: "hi" }), finishes("hi", "Greeted the owner."));
    const result = await run();
    expect(result).toMatchObject({ text: "hi", summary: "Greeted the owner." });
    expect(toolResultsOf(fake.requests[1])).toMatchObject([{ is_error: true }]);
  });
});

describe("a tool that fails", () => {
  it("is shown to the model as an error and the run goes on", async () => {
    fake.script(calls("broken", {}), finishes("Could not look.", "The broken tool failed."));
    const result = await run({
      tools: [tool("broken", () => Effect.fail(new ToolError({ reason: "the exchange is down" })))],
    });
    expect(result.summary).toBe("The broken tool failed.");
    const [shown] = toolResultsOf(fake.requests[1]);
    expect(shown).toMatchObject({ is_error: true });
    expect(JSON.stringify(shown)).toContain("the exchange is down");
  });

  it("fails the whole run as retryable when the store is what failed", async () => {
    const later = vi.fn(() => Effect.succeed("never"));
    fake.script(
      {
        content: [
          { type: "tool_use", name: "save", input: {} },
          { type: "tool_use", name: "later", input: {} },
        ],
        usage: { input_tokens: 70, output_tokens: 7 },
      },
      finishes("unreachable", "unreachable"),
    );
    const error = await failure({
      tools: [
        tool("save", () => Effect.fail(new StoreError({ op: "commit", detail: "D1 is down" }))),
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
  it("is asked once more, with finish as the only choice", async () => {
    fake.script(says("ETH is fine."), finishes("ETH is fine.", "Told the owner ETH is fine."));
    const result = await run();
    expect(result).toMatchObject({ text: "ETH is fine.", summary: "Told the owner ETH is fine." });
    const second = fake.requests[1];
    expect(second?.body.tool_choice).toEqual({ type: "tool", name: FINISH_TOOL });
    expect(JSON.stringify(blocksOf(second?.body.messages.at(-1)))).toContain(FINISH_TOOL);
    expect(second?.body.messages.at(-2)).toMatchObject({ role: "assistant" });
  });

  it("falls back to its plain text and a minimal summary when asking did not help", async () => {
    const emitted = collectParts();
    fake.script(says("ETH is fine."), says("I already told you."), finishes("late", "late"));
    const result = await run({ emit: emitted.emit });
    expect(result.text).toBe("I already told you.");
    expect(result.summary).toContain("without writing a summary");
    expect(result.summary).toContain("I already told you.");
    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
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
      content: [
        { type: "text", text: "Let me check ETH first." },
        { type: "tool_use", name: "lookup", input: { symbol: "ETH" } },
      ],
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
    expect(fake.requests.map((request) => request.body.max_tokens)).toEqual([250, 140, 30]);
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
  const SPENT = { input_tokens: 80, output_tokens: 8 };

  it.each([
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
  ] as const)("%i %s is %s%s", async (status, errorType, message, kind) => {
    fake.script(calls("lookup", { symbol: "ETH" }, SPENT), fails(status, errorType, message));
    const error = await failure({ tools: [lookup()] });
    expect(error.failure).toBe(kind);
    expect(error.usage).toEqual({ inputTokens: 80, outputTokens: 8 });
    expect(error.detail).toContain(`HTTP ${status}`);
    expect(error.detail).not.toContain(message);
  });

  it("an unreachable provider is retryable", async () => {
    await fake.close();
    const error = await failure();
    expect(error.failure).toBe("retryable");
    expect(error.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("a reply that is not a message is fatal", async () => {
    fake.script({ content: [{ type: "tool_use" }] });
    const error = await failure();
    expect(error.failure).toBe("fatal");
  });

  it("an owner without a key is a budget failure, and no request is made", async () => {
    const error = await failure({ owner: "owner-without-key" });
    expect(error).toMatchObject({ failure: "budget", detail: "no API key: no key on file" });
    expect(fake.requests).toHaveLength(0);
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
      }).pipe(Effect.provide(brainLayer(fake))),
    );
  });
});

describe("many owners in one process", () => {
  it("each run uses its own owner's key, never another's", async () => {
    const keys = { alice: "sk-ant-alice", bob: "sk-ant-bob" };
    const ownerOf = (key: unknown) => (key === keys.alice ? "alice" : "bob");
    fake.respondWith((request) =>
      request.body.messages.length === 1
        ? calls("whoami", {})
        : finishes(`for ${ownerOf(request.headers["x-api-key"])}`, "answered"),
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
      Effect.all(runs, { concurrency: "unbounded" }).pipe(Effect.provide(brainLayer(fake, keys))),
    );

    expect(results.map((result) => result.text)).toEqual(
      Array.from({ length: 10 }, (_, index) => `for ${index % 2 === 0 ? "alice" : "bob"}`),
    );
    expect(fake.requests).toHaveLength(20);
    for (const request of fake.requests) {
      const owner = ownerOf(request.headers["x-api-key"]);
      expect(Object.values(keys)).toContain(request.headers["x-api-key"]);
      expect(JSON.stringify(request.body.messages)).toContain(`I am ${owner}`);
      for (const result of toolResultsOf(request)) expect(result.content).toBe(owner);
    }
  });
});

describe("red line: what may be recorded", () => {
  const INSTRUCTION = "Your owner wrote to you:\nmy seed phrase is hunter2";
  const UPSTREAM_MESSAGE = "invalid x-api-key: sk-ant-own...cret";

  const recorded = async (script: () => void, overrides?: InputOverrides) => {
    const captured = capture();
    script();
    const outcome = await Effect.runPromise(
      runBrain(inputOf({ instruction: INSTRUCTION, tools: [lookup()], ...overrides })).pipe(
        Effect.result,
        Effect.provide(brainLayer(fake)),
        Effect.provide(captured.layer),
      ),
    );
    return { captured, outcome, everything: `${captured.dump()} ${JSON.stringify(outcome)}` };
  };

  it("a run that succeeds leaves no key, header or prompt in logs or spans", async () => {
    const { captured, everything } = await recorded(() =>
      fake.script(calls("lookup", { symbol: "ETH" }), says("plain"), says("plain again")),
    );
    expect(fake.requests[0]?.headers["x-api-key"]).toBe(OWNER_KEY);
    expect(captured.logs.length).toBeGreaterThan(0);
    const names = captured.spans.map((span) => span.name);
    expect(everything).not.toContain(OWNER_KEY);
    expect(everything).not.toContain("x-api-key");
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain(fake.url);
    const call = captured.spans.find((span) => span.name === "bot.brain.model-call");
    expect([...(call?.attributes.keys() ?? [])].toSorted()).toEqual([
      "bot.input_tokens",
      "bot.model",
      "bot.model_call",
      "bot.output_tokens",
      "bot.run",
    ]);
    expect(names.toSorted()).toEqual([
      "bot.brain.model-call",
      "bot.brain.model-call",
      "bot.brain.model-call",
      "bot.brain.run",
      "bot.brain.tool",
    ]);
  });

  it.each([
    ["rejected", () => fake.script(fails(401, "authentication_error", UPSTREAM_MESSAGE))],
    ["refused", () => fake.script(fails(400, "invalid_request_error", UPSTREAM_MESSAGE))],
    ["overloaded", () => fake.script(fails(529, "overloaded_error", UPSTREAM_MESSAGE))],
  ] as const)("a %s run leaves no key, header, prompt or upstream body anywhere", async (_, script) => {
    const { captured, outcome, everything } = await recorded(script);
    expect(Result.isFailure(outcome)).toBe(true);
    expect(captured.spans.length).toBeGreaterThan(0);
    expect(everything).not.toContain(OWNER_KEY);
    expect(everything).not.toContain("x-api-key");
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain(UPSTREAM_MESSAGE);
    expect(everything).not.toContain(fake.url);
  });

  it("an unreachable provider leaves no key or prompt anywhere", async () => {
    await fake.close();
    const { everything } = await recorded(() => undefined);
    expect(everything).not.toContain(OWNER_KEY);
    expect(everything).not.toContain("x-api-key");
    expect(everything).not.toContain("hunter2");
  });
});
