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
import { InputError, type InputFailure } from "@/lib/core/input-error";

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

// Only `name`, `message` and the input facts may cross: the serializer sends every own property,
// `stack` and `cause` included.
const bareError = (message: string, input?: InputFailure | "uncoded"): Error => {
  const error =
    input === undefined || input === "uncoded"
      ? new Error(message)
      : new InputError(message, input);
  delete error.stack;
  if (input) markUserInput(error);
  return error;
};

const USER_INPUT = Symbol.for("folio/user-input");

// Non-enumerable, so it stays on the server: the log uses it to keep user mistakes out of the error level.
const markUserInput = (error: Error): void => {
  Object.defineProperty(error, USER_INPUT, { value: true });
};

/** Whether a rejected server fn failed on the user's input (a form mistake, not a server fault). */
export const isUserInputError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && USER_INPUT in error;

// Without a code the message is already the sentence, so only the message crosses.
const inputFailureOf = (error: InvalidInput): InputFailure | "uncoded" =>
  error.code === undefined
    ? "uncoded"
    : {
        code: error.code,
        ...(error.field === undefined ? {} : { field: error.field }),
        ...(error.params === undefined ? {} : { params: error.params }),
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
    if (isUpstream(error))
      return { error: bareError(upstreamClientMessage(error)), internal: false };
    return {
      error: bareError(
        error.message,
        error._tag === "db/InvalidInput" ? inputFailureOf(error) : undefined,
      ),
      internal: false,
    };
  }
  return { error: bareError(`${INTERNAL_ERROR_MESSAGE} (ref ${ref})`), internal: true };
};

interface ValidatorIssue {
  readonly code?: string;
  readonly message?: string;
  readonly path?: readonly unknown[];
  readonly maximum?: unknown;
  readonly expected?: unknown;
  readonly params?: { readonly code?: unknown; readonly [key: string]: unknown };
}

// A schema's own refinement names its code in `params.code`; the other params word the sentence.
const ownCode = (issue: ValidatorIssue): InputFailure | undefined => {
  const { code, ...rest } = issue.params ?? {};
  if (typeof code !== "string") return undefined;
  const params = Object.fromEntries(
    Object.entries(rest).filter(
      (e): e is [string, string | number] => typeof e[1] === "string" || typeof e[1] === "number",
    ),
  );
  return { code, ...(Object.keys(params).length > 0 ? { params } : {}) };
};

const isIssueList = (v: unknown): v is readonly ValidatorIssue[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((i) => typeof i === "object" && i !== null && Array.isArray(i.path));

// The deepest named key: `drafts.0.amount` names `amount`.
const fieldOfPath = (path: readonly unknown[]): string | undefined =>
  path.filter((p): p is string => typeof p === "string").at(-1);

const inputFailureOfIssue = (issue: ValidatorIssue): InputFailure => {
  const field = fieldOfPath(issue.path ?? []);
  const base = field === undefined ? {} : { field };
  const own = ownCode(issue);
  if (own) return { ...own, ...base };
  if (issue.code === "too_small") return { code: "required", ...base };
  if (issue.code === "invalid_type" && issue.expected === "number") {
    return { code: "notNumber", ...base };
  }
  if (issue.code === "too_big" && typeof issue.maximum === "number") {
    return { code: "tooLong", ...base, params: { max: issue.maximum } };
  }
  return { code: "invalid", ...base };
};

/**
 * A server fn's input validator rejected the request. TanStack Start throws those as a plain `Error`
 * whose message is the issue list as JSON; this turns it into a sentence plus the facts the client
 * words in the user's language. Anything else passes through as `undefined`.
 */
export const fromValidatorFailure = (error: unknown): Error | undefined => {
  if (!(error instanceof Error)) return undefined;
  let issues: unknown;
  try {
    issues = JSON.parse(error.message);
  } catch {
    return undefined;
  }
  if (!isIssueList(issues)) return undefined;
  const [first] = issues;
  const input = inputFailureOfIssue(first);
  return bareError(
    `${input.field ?? "input"}: ${first.message ?? "invalid"}`.replace(/\s+/g, " "),
    input,
  );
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
