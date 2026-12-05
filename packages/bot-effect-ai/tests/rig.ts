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
  type EffectAiBrainSettings,
  effectAiBrainLayer,
  encodeModelRef,
  ModelSource,
  type Provider,
  resolveModel,
} from "../src";
import type { Fake } from "./fakes";

export const OWNER = "owner-1";

export const KEYS: Record<Provider, string> = {
  anthropic: "sk-ant-owner-1-secret",
  openai: "sk-proj-owner-1-secret",
  openrouter: "sk-or-v1-owner-1-secret",
};

/** A slash and a colon in the id, as OpenRouter's have, to prove the reference survives them. */
export const MODELS: Record<Provider, string> = {
  anthropic: "claude-test-model",
  openai: "gpt-test-model",
  openrouter: "vendor/test-model:free",
};

export const refOf = (provider: Provider): string =>
  encodeModelRef({ provider, model: MODELS[provider] });

/** What a host would have on file for one owner. */
export interface Owned {
  readonly keys: Partial<Record<Provider, string>>;
  readonly defaultModel?: string;
  readonly choreModel?: string;
}

/** Owners and what they have on file; an owner not listed has nothing. */
const modelSourceLayer = (owners: Readonly<Record<string, Owned>>) =>
  Layer.succeed(ModelSource, {
    resolve: (owner, requested, role) => {
      const owned = owners[owner] ?? { keys: {} };
      const keys = Object.fromEntries(
        Object.entries(owned.keys).map(([provider, key]) => [provider, Redacted.make(key)]),
      );
      return resolveModel(
        { keys, defaultModel: owned.defaultModel, choreModel: owned.choreModel },
        requested,
        role,
      );
    },
  });

export const settingsFor = (fakes: ReadonlyArray<Pick<Fake, "provider" | "baseUrl">>) => ({
  baseUrls: Object.fromEntries(fakes.map((fake) => [fake.provider, fake.baseUrl])),
});

/** The owner has a key for every fake given, and the first one's model as the default. */
const ownedFor = (fakes: ReadonlyArray<Pick<Fake, "provider">>): Owned => ({
  keys: Object.fromEntries(fakes.map((fake) => [fake.provider, KEYS[fake.provider]])),
  ...(fakes[0] === undefined ? {} : { defaultModel: refOf(fakes[0].provider) }),
});

export const brainLayer = (
  fakes: ReadonlyArray<Pick<Fake, "provider" | "baseUrl">>,
  owners: Readonly<Record<string, Owned>> = { [OWNER]: ownedFor(fakes) },
  settings?: Partial<EffectAiBrainSettings>,
) =>
  effectAiBrainLayer({ ...settingsFor(fakes), ...settings }).pipe(
    Layer.provide(modelSourceLayer(owners)),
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
  readonly model?: string;
  readonly role?: BrainInput["role"];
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
    private: false,
    events: [],
    lateByMs: 0,
    instruction: overrides.instruction ?? "The user wrote to you:\nhello",
  },
  tools: overrides.tools ?? [],
  limits: { ...DEFAULT_LIMITS, ...overrides.limits },
  model: overrides.model,
  role: overrides.role,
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

/** What a consumer of the parts holds as the answer: the deltas since the last reset. */
export const shownText = (parts: ReadonlyArray<BrainPart>): string =>
  parts.reduce(
    (text, part) =>
      part.type === "text-reset" ? "" : part.type === "text-delta" ? text + part.delta : text,
    "",
  );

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
