/**
 * What a server fn rejected about the user's input, riding on the client error next to its English
 * `message`. `code` picks the sentence, `field` names the input it is about.
 */
export interface InputFailure {
  readonly code: string;
  readonly field?: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

/**
 * The error a server fn rejects with for bad input. Its own class so the serializer can carry the
 * facts: TanStack Start sends a plain `Error` as its message only.
 */
export class InputError extends Error implements InputFailure {
  readonly code: string;
  readonly field?: string;
  readonly params?: Readonly<Record<string, string | number>>;

  constructor(message: string, failure: InputFailure) {
    super(message);
    this.name = "InputError";
    this.code = failure.code;
    if (failure.field !== undefined) this.field = failure.field;
    if (failure.params !== undefined) this.params = failure.params;
  }
}

/** The input facts of an error a server fn rejected with, or `null` when it was not about input. */
export function inputFailureOf(error: unknown): InputFailure | null {
  if (typeof error !== "object" || error === null) return null;
  const { code, field, params } = error as Record<string, unknown>;
  if (typeof code !== "string") return null;
  return {
    code,
    ...(typeof field === "string" ? { field } : {}),
    ...(typeof params === "object" && params !== null
      ? { params: params as InputFailure["params"] }
      : {}),
  };
}
