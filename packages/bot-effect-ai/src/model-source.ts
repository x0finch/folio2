import { Context, Data, Effect, Option, type Redacted } from "effect";
import { isProvider, type ModelRef, type Provider, parseModelRef } from "./model-ref";

export type ModelUnavailableReason = "no-key" | "no-default" | "unknown-provider";

/** Why an owner's run has no model to run on. The message is what the owner is told. */
export class ModelUnavailable extends Data.TaggedError("bot-effect-ai/ModelUnavailable")<{
  readonly reason: ModelUnavailableReason;
  /** The provider at fault, as written; absent when no default is set. */
  readonly provider?: string | undefined;
}> {
  override get message() {
    if (this.reason === "no-key")
      return `no API key for ${this.provider}; add one, or pick a model from another provider`;
    if (this.reason === "unknown-provider")
      return `unknown model provider "${this.provider}"; pick another model`;
    return "no default model is set; choose one";
  }
}

export interface ResolvedModel extends ModelRef {
  readonly apiKey: Redacted.Redacted<string>;
}

/**
 * Which model and key a run uses. Asked once per run, so a rotated key or a changed default is
 * picked up; `requested` is the owner's pick for the conversation, absent on the bot's own runs.
 */
export class ModelSource extends Context.Service<
  ModelSource,
  {
    readonly resolve: (
      owner: string,
      requested: ModelRef | undefined,
    ) => Effect.Effect<ResolvedModel, ModelUnavailable>;
  }
>()("bot-effect-ai/ModelSource") {}

/** What a host stores for one owner: a key per provider (any subset) and one default model. */
export interface OwnerModels {
  readonly keys: Partial<Record<Provider, Redacted.Redacted<string>>>;
  /** The default in its string form, as stored. */
  readonly defaultModel?: string | undefined;
}

/**
 * The resolution rule for a `ModelSource`: the pick, else the default, and never a silent switch
 * to another provider when the chosen one has no key.
 */
export const resolveModel = (
  owned: OwnerModels,
  requested: ModelRef | undefined,
): Effect.Effect<ResolvedModel, ModelUnavailable> =>
  Effect.gen(function* () {
    const ref = requested ?? (yield* defaultOf(owned.defaultModel));
    const apiKey = owned.keys[ref.provider];
    if (apiKey === undefined)
      return yield* new ModelUnavailable({ reason: "no-key", provider: ref.provider });
    return { provider: ref.provider, model: ref.model, apiKey };
  });

const defaultOf = (stored: string | undefined): Effect.Effect<ModelRef, ModelUnavailable> => {
  if (stored === undefined) return Effect.fail(new ModelUnavailable({ reason: "no-default" }));
  const parsed = parseModelRef(stored);
  if (Option.isSome(parsed)) return Effect.succeed(parsed.value);
  const provider = stored.split(":", 1)[0] ?? "";
  // A default with a known provider but no model id is as good as none.
  return Effect.fail(
    isProvider(provider)
      ? new ModelUnavailable({ reason: "no-default" })
      : new ModelUnavailable({ reason: "unknown-provider", provider }),
  );
};
