// WebAuthn authenticator data: 32 bytes of RP id hash, then one flags byte.
const FLAGS_OFFSET = 32;
const USER_VERIFIED = 0x04;

/**
 * Whether the authenticator checked who is there (PIN or biometrics), read from an assertion's
 * `authenticatorData` (base64url). The data is covered by the signature the plugin verifies next,
 * so reading the flag before that check is safe: a forged flag fails the signature.
 */
export const assertionUserVerified = (authenticatorData: unknown): boolean => {
  if (typeof authenticatorData !== "string") return false;
  const bytes = Buffer.from(authenticatorData, "base64url");
  const flags = bytes[FLAGS_OFFSET];
  return flags !== undefined && (flags & USER_VERIFIED) !== 0;
};
