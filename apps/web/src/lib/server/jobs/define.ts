import { Effect, Result, Schema, type SchemaIssue } from "effect";
import { JOB_DEFAULT_MAX_ATTEMPTS, JOB_DEFAULT_TIMEOUT_MS } from "./constants";

// A job kind declares itself once: its payload schema, its handler and its limits. Bodies carry only
// ids, never data: data is read at run time and may change while queued. The stored body is
// `{ kind, ...payload }`, decoded on every run: a job outlives a deploy, so an old-shaped body can
// reach a new handler.

/** A job ready to run: decoded, with its definition's limits. */
export interface BoundJob {
  readonly kind: string;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly run: Effect.Effect<void, Error>;
  giveUp(reason: string): Effect.Effect<void, Error>;
}

/** Method syntax on purpose: it keeps definitions of different payloads assignable to one list type. */
export interface JobDefinition<K extends string, P> {
  readonly kind: K;
  readonly maxAttempts: number;
  /** How long one attempt may run; also its lease, so a crashed run is claimed again after it. */
  readonly timeoutMs: number;
  /** Errors carry paths and issue kinds only, never values: bodies hold ids we must not log. */
  decode(body: unknown): Result.Result<{ readonly kind: K } & P, string>;
  bind(payload: P): BoundJob;
}

export type AnyJobDefinition = JobDefinition<string, unknown>;

/** The stored body of a definition's jobs. */
export type JobOf<D> = D extends JobDefinition<infer K, infer P> ? { readonly kind: K } & P : never;

type PayloadFields = Schema.Struct.Fields;

export const defineJob = <const K extends string, const F extends PayloadFields>(spec: {
  readonly kind: K;
  /** The body's fields besides `kind`. */
  readonly payload: F;
  /** Fails only when a retry may help; the runner retries, then buries. */
  readonly run: (payload: Schema.Struct.Type<F>) => Effect.Effect<void, Error>;
  /** Cleanup before the job is buried; a failure here is only logged. */
  readonly onGiveUp?: (
    payload: Schema.Struct.Type<F>,
    reason: string,
  ) => Effect.Effect<void, Error>;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
}): JobDefinition<K, Schema.Struct.Type<F>> => {
  type Body = { readonly kind: K } & Schema.Struct.Type<F>;
  // The fields are plain schemas with no decoding services; a generic `F` can't show that to the checker.
  const decoder = Schema.decodeUnknownResult(
    Schema.Struct({
      ...spec.payload,
      kind: Schema.Literal(spec.kind),
    }) as unknown as Schema.Decoder<Body>,
  );
  const maxAttempts = spec.maxAttempts ?? JOB_DEFAULT_MAX_ATTEMPTS;
  const timeoutMs = spec.timeoutMs ?? JOB_DEFAULT_TIMEOUT_MS;
  const onGiveUp = spec.onGiveUp ?? (() => Effect.void);
  return {
    kind: spec.kind,
    maxAttempts,
    timeoutMs,
    decode: (body) => Result.mapError(decoder(body), (error) => describeIssues(error.issue)),
    bind: (payload) => ({
      kind: spec.kind,
      maxAttempts,
      timeoutMs,
      run: Effect.suspend(() => spec.run(payload)),
      giveUp: (reason) => Effect.suspend(() => onGiveUp(payload, reason)),
    }),
  };
};

const describeIssues = (issue: SchemaIssue.Issue): string =>
  issuesOf(issue, [])
    .map(({ path, tag }) => `${path.map(String).join(".") || "<root>"}: ${tag}`)
    .join("; ");

const issuesOf = (
  issue: SchemaIssue.Issue,
  path: readonly PropertyKey[],
): { readonly path: readonly PropertyKey[]; readonly tag: string }[] => {
  switch (issue._tag) {
    case "Pointer":
      return issuesOf(issue.issue, [...path, ...issue.path]);
    case "Filter":
    case "Encoding":
      return issuesOf(issue.issue, path);
    case "Composite":
    case "AnyOf":
      return issue.issues.flatMap((inner) => issuesOf(inner, path));
    default:
      return [{ path, tag: issue._tag }];
  }
};
