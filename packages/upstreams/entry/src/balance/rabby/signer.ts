import { Context, Effect, Option } from "effect";
import type { SigningFailure } from "../../runtime/errors";

export type SignRequest = (
  method: string,
  path: string,
  params: Record<string, unknown>,
) => Effect.Effect<Record<string, string>, SigningFailure>;

// The signer: an optional service read with `Effect.serviceOption`, so the `R` channel stays clean (same scheme as `Fetcher` / `SlotCacheOverride`).
// Why a service rather than a direct call: tests provide a fake, so the signing wiring (is params the copy that was sent, are all headers
// present) is pinned without running the real signer; production provides none and takes the dynamic import below.
export class RabbySigner extends Context.Service<RabbySigner, SignRequest>()(
  "upstreams/RabbySigner",
) {}

// When none is provided: load the real one on demand.
// Dynamic import: evaluating the vendored bundle compiles its wasm, so it loads on first use. The module system caches it.
const realSigner: SignRequest = (method, path, params) =>
  Effect.flatMap(
    Effect.promise(() => import("./sign")),
    (mod) => mod.signRabbyRequest(method, path, params),
  );

export const currentSigner: Effect.Effect<SignRequest> = Effect.map(
  Effect.serviceOption(RabbySigner),
  (override) => (Option.isSome(override) ? override.value : realSigner),
);
