import { inspect } from "node:util";
import {
  type BotTool,
  Brain,
  type BrainError,
  type BrainInput,
  type BrainPart,
  type BrainResult,
  DEFAULT_LIMITS,
  type Limits,
  MESSAGE,
} from "@folio/bot";
import { Effect, Layer, Logger, Redacted, Tracer } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  ApiKeySource,
  ApiKeyUnavailable,
  type EffectAiBrainSettings,
  effectAiBrainLayer,
} from "../src";
import type { FakeAnthropic } from "./fake-anthropic";

export const OWNER = "owner-1";
export const OWNER_KEY = "sk-ant-owner-1-secret";
export const MODEL = "claude-test-model";

/** Owners and their keys; an owner not listed has none. */
const keySourceLayer = (keys: Readonly<Record<string, string>> = { [OWNER]: OWNER_KEY }) =>
  Layer.succeed(ApiKeySource, {
    keyFor: (owner) => {
      const key = keys[owner];
      return key === undefined
        ? Effect.fail(new ApiKeyUnavailable({ reason: "no key on file" }))
        : Effect.succeed(Redacted.make(key));
    },
  });

export const brainLayer = (
  fake: Pick<FakeAnthropic, "url">,
  keys?: Readonly<Record<string, string>>,
  settings?: Partial<EffectAiBrainSettings>,
) =>
  effectAiBrainLayer({ model: MODEL, baseUrl: fake.url, ...settings }).pipe(
    Layer.provide(keySourceLayer(keys)),
    Layer.provide(FetchHttpClient.layer),
  );

export const tool = (
  name: string,
  execute: BotTool["execute"],
  parameters: unknown = { type: "object", properties: {} },
): BotTool => ({ name, description: `the ${name} tool`, parameters, execute });

export interface InputOverrides {
  readonly owner?: string;
  readonly runId?: string;
  readonly picture?: BrainInput["picture"];
  readonly instruction?: string;
  readonly tools?: ReadonlyArray<BotTool>;
  readonly limits?: Partial<Limits>;
  readonly emit?: BrainInput["emit"];
}

export const inputOf = (overrides: InputOverrides = {}): BrainInput => ({
  owner: overrides.owner ?? OWNER,
  runId: overrides.runId ?? "run-1",
  picture: overrides.picture ?? [],
  trigger: {
    kind: MESSAGE,
    thread: "main",
    provenance: "owner",
    events: [],
    lateByMs: 0,
    instruction: overrides.instruction ?? "Your owner wrote to you:\nhello",
  },
  tools: overrides.tools ?? [],
  limits: { ...DEFAULT_LIMITS, ...overrides.limits },
  emit: overrides.emit ?? (() => Effect.void),
});

export const runBrain = (input: BrainInput): Effect.Effect<BrainResult, BrainError, Brain> =>
  Effect.gen(function* () {
    const brain = yield* Brain;
    return yield* brain.run(input);
  });

export const collectParts = () => {
  const parts: Array<BrainPart> = [];
  return {
    parts,
    emit: (part: BrainPart) =>
      Effect.sync(() => {
        parts.push(part);
      }),
  };
};

/** Every log line and everything a span was given, to prove what is absent from them. */
export const capture = () => {
  const logs: Array<string> = [];
  const spans: Array<{
    readonly name: string;
    readonly attributes: Map<string, unknown>;
    /** How the span ended, failure included: an error object is where a request would hide. */
    ended?: string;
  }> = [];
  const logger = Logger.map(Logger.formatJson, (line) => {
    logs.push(line);
  });
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const attributes = new Map<string, unknown>();
      const captured: (typeof spans)[number] = { name: options.name, attributes };
      spans.push(captured);
      const record = span.attribute.bind(span);
      span.attribute = (key, value) => {
        attributes.set(key, value);
        record(key, value);
      };
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        captured.ended = `${inspect(exit, { depth: null })} ${JSON.stringify(exit)}`;
        end(endTime, exit);
      };
      return span;
    },
  });
  return {
    logs,
    spans,
    dump: () =>
      JSON.stringify([logs, spans.map((span) => [span.name, [...span.attributes], span.ended])]),
    layer: Layer.merge(Logger.layer([logger]), Layer.succeed(Tracer.Tracer, tracer)),
  };
};
