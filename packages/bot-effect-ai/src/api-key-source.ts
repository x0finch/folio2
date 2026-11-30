import { Context, Data, type Effect, type Redacted } from "effect";

/** The owner has no usable key: none stored, revoked, or the host refuses to spend on them. */
export class ApiKeyUnavailable extends Data.TaggedError("bot-effect-ai/ApiKeyUnavailable")<{
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

/** Where a run's provider key comes from. Asked once per run, so a rotated key is picked up. */
export class ApiKeySource extends Context.Service<
  ApiKeySource,
  {
    readonly keyFor: (owner: string) => Effect.Effect<Redacted.Redacted<string>, ApiKeyUnavailable>;
  }
>()("bot-effect-ai/ApiKeySource") {}
