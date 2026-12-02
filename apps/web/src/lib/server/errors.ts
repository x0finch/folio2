import { registry as connectorRegistry } from "@folio/connectors";
import type { InvalidInput, NotFound, SyncFailure } from "@folio/db";
import {
  failureOf,
  type UpstreamError,
  type UpstreamFailure,
  type UpstreamTier,
} from "@folio/upstream-basic";
import { upstreamLabel } from "@folio/upstreams";
import { Cause, Option } from "effect";

// Failures a handler may surface, and the single mapping to what a client may read.

/** What a handler's `E` may hold: failures whose message is written for the user. Anything else is a defect. */
export type AppError = UpstreamError | NotFound | InvalidInput;

/** What the client reads for any failure that isn't an `AppError`; the log line carries the same `ref`. */
export const INTERNAL_ERROR_MESSAGE = "Something went wrong on the server";

// Not `instanceof Error`: `Data.TaggedError` extends Error too. Upstream errors are the ones with an `upstream` field.
const isUpstream = (error: object): error is UpstreamError => "upstream" in error;

const USER_FACING_TAGS: ReadonlySet<string> = new Set(["db/NotFound", "db/InvalidInput"]);

const isAppError = (error: unknown): error is AppError =>
  typeof error === "object" &&
  error !== null &&
  (isUpstream(error) || USER_FACING_TAGS.has((error as { _tag?: unknown })._tag as string));

// For the server log: tag, pathname, status; never query or credentials.
const upstreamLogMessage = (error: UpstreamError): string =>
  `${error.upstream} ${error._tag} on ${error.where}${
    error.status !== undefined ? ` (${error.status})` : ""
  }`;

/** For server-side logs: upstream errors get a composed message, others pass through unchanged. */
export const toError = (error: Error): Error =>
  isUpstream(error) ? new Error(upstreamLogMessage(error), { cause: error }) : error;

// A fetch that timed out names the account's connector, not the upstream.
const displayName = (id: string): string =>
  upstreamLabel(id) ?? connectorRegistry.get(id)?.label ?? id;

const named = (failure: UpstreamFailure): UpstreamFailure => ({
  ...failure,
  upstream: displayName(failure.upstream),
});

/** A sync failure as the browser may see it: the upstream's display name in place of its id. */
export const namedFailure = (failure: SyncFailure): SyncFailure =>
  failure.tier === "internal" ? failure : named(failure);

// The panel words the same facts per locale (`Sync.failure*`); a form error crosses as one string.
const CLIENT_SENTENCE: Record<UpstreamTier, (name: string) => string> = {
  auth: (name) => `${name} rejected the credentials`,
  "rate-limited": (name) => `Rate limited by ${name}, try again shortly`,
  blocked: (name) => `${name} blocks requests from this server`,
  unavailable: (name) => `${name} is not responding, try again shortly`,
  refused: (name) => `${name} refused the request`,
  parse: (name) => `${name} sent a reply Folio can't read`,
};

// Never the pathname: it can hold an address or an xpub.
const upstreamClientMessage = (error: UpstreamError): string => {
  const { tier, upstream, status } = named(failureOf(error));
  return `${CLIENT_SENTENCE[tier](upstream)}${status === undefined ? "" : ` (${status})`}`;
};

// Only `name` and `message` may cross: the serializer sends every own property, `stack` and `cause` included.
const bareError = (message: string): Error => {
  const error = new Error(message);
  delete error.stack;
  return error;
};

/**
 * The one error a client may see for a failed run. A typed `AppError` keeps its message; a defect,
 * an interruption or a failure no handler should have surfaced becomes the generic message plus `ref`.
 */
export const toClientError = (
  cause: Cause.Cause<unknown>,
  ref: string,
): { readonly error: Error; readonly internal: boolean } => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure) && isAppError(failure.value)) {
    const error = failure.value;
    return {
      error: bareError(isUpstream(error) ? upstreamClientMessage(error) : error.message),
      internal: false,
    };
  }
  return { error: bareError(`${INTERNAL_ERROR_MESSAGE} (ref ${ref})`), internal: true };
};

const PRETTY_CAUSE = Symbol.for("folio/pretty-cause");

/** Attaches the full `Cause.pretty` to an error thrown out of the runtime; plain values pass through. */
export const withPrettyCause = (error: unknown, pretty: string): unknown => {
  if (typeof error === "object" && error !== null) {
    // Redefinable: the same error object can be rejected by the runtime more than once.
    const existing = Object.getOwnPropertyDescriptor(error, PRETTY_CAUSE);
    if (existing ? existing.configurable : Object.isExtensible(error)) {
      Object.defineProperty(error, PRETTY_CAUSE, {
        value: pretty,
        configurable: true,
        writable: true,
      });
    }
  }
  return error;
};

/** The full cause of an error rejected by the runtime, if it came from there. */
export const prettyCauseOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null
    ? (error as { [PRETTY_CAUSE]?: string })[PRETTY_CAUSE]
    : undefined;
