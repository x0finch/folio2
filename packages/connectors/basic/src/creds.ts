import type { StandardSchemaV1 } from "@standard-schema/spec";

// Exposure level (all creds are stored encrypted at rest; this only governs export/input):
//   public = kept whole (e.g. address); semi = kept masked (e.g. apiKey); secret = dropped.
export type CredFieldType = "public" | "semi" | "secret";

export interface CredField<T = unknown> {
  readonly key: string;
  readonly type: CredFieldType;
  readonly validator: StandardSchemaV1<unknown, T>;
  // Doubles as the i18n key; falls back to English. Same for `desc`.
  readonly label: string;
  readonly desc?: string;
  /** The form two spellings of one value share (an EVM address in any letter case); absent: trimmed as typed. */
  readonly canonical?: (value: string) => string;
}

export type CredsOf<C extends readonly CredField[]> = {
  readonly [E in C[number] as E["key"]]: E extends CredField<infer T> ? T : never;
};

export function secretKeys(fields: readonly CredField[]): string[] {
  return fields.filter((f) => f.type === "secret").map((f) => f.key);
}
export function semiKeys(fields: readonly CredField[]): string[] {
  return fields.filter((f) => f.type === "semi").map((f) => f.key);
}
export function publicKeys(fields: readonly CredField[]): string[] {
  return fields.filter((f) => f.type === "public").map((f) => f.key);
}

/**
 * What the account reads from, for spotting the same wallet or key added twice: its public and
 * semi values in canonical form. Secrets never take part, and neither does a connector with no
 * upstream (manual), whose creds are only its opening entry.
 */
export function accountIdentity(
  fields: readonly CredField[],
  values: Readonly<Record<string, string>>,
): string {
  return JSON.stringify(
    fields
      .filter((f) => f.type !== "secret")
      .map((f) => {
        const value = (values[f.key] ?? "").trim();
        return [f.key, f.canonical ? f.canonical(value) : value];
      }),
  );
}

// Deterministic, recognisable mask that keeps a few chars at each end.
export function maskCredential(value: string): string {
  if (!value) return "";
  if (value.length <= 6) return "…";
  const head = value.length >= 12 ? 4 : 2;
  const tail = value.length >= 12 ? 4 : 2;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/** One credential field failed its validator; `field` is its key. */
export class CredentialValidationError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`${field}: ${reason}`);
  }
}

// Inputs are always strings (form or decrypted creds); validators coerce to their output type.
// Returns only declared fields; throws on the first invalid one.
export async function validateCredentials(
  fields: readonly CredField[],
  values: Record<string, string>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    let result = field.validator["~standard"].validate(values[field.key]);
    if (result instanceof Promise) result = await result;
    if (result.issues) {
      const msg = result.issues.map((iss) => iss.message).join("; ");
      throw new CredentialValidationError(field.key, msg);
    }
    out[field.key] = result.value;
  }
  return out;
}
