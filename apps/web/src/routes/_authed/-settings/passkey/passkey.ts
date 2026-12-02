export interface PasskeyRow {
  id: string; // better-auth row id; rename/delete take this
  credentialID: string; // WebAuthn credential id; the device marker stores this. Don't mix them up.
  name?: string | null;
  createdAt: string | Date; // may be a string after fetch deserialization
  aaguid?: string | null;
  backedUp?: boolean | null;
  transports?: string | null;
}

export function errorCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String(err.code) : undefined;
}

const REFUSED_CODES: ReadonlySet<string> = new Set([
  "AUTH_CANCELLED",
  "ERROR_CEREMONY_ABORTED",
  "NotAllowedError",
]);

/**
 * The ceremony was cancelled, timed out, or refused by an authenticator that can't verify the user
 * (a security key without a PIN, when Folio requires one): browsers report all of these as one
 * `NotAllowedError`, which better-auth passes on as a code or as the browser's raw message.
 */
export function isPasskeyRefused(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, name, message } = err as { code?: unknown; name?: unknown; message?: unknown };
  if (REFUSED_CODES.has(String(code)) || name === "NotAllowedError") return true;
  return typeof message === "string" && /not allowed|cancell?ed/i.test(message);
}

/**
 * Adding a passkey needs a fresh session (better-auth freshAge = 1 day) while sessions last 7 days.
 * Don't disable the check: it stops a stolen session from silently planting a passkey. Re-verify
 * instead; verification skips freshness and rebuilds the session.
 */
export const SESSION_NOT_FRESH = "SESSION_NOT_FRESH";
