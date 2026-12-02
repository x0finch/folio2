import { passkey } from "@better-auth/passkey";
import { createAuthAdapter } from "@folio/db";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { config } from "@/lib/server/platform/config";
import { databaseConnection } from "@/lib/server/platform/database";
import { derivePasskeyRp } from "./passkey-rp";
import { assertionUserVerified } from "./passkey-uv";

// Equals better-auth's default; see `cookieCache` below.
const SESSION_COOKIE_CACHE_MAX_AGE_S = 5 * 60;

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const PASSKEY_VERIFY_PATH = "/passkey/verify-authentication";

// The plugin asks for user verification as "preferred" on sign-in and never checks that it happened,
// so a key that only proves presence (a touch) would sign in and unlock the idle lock. Refused here.
const requireUserVerification = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== PASSKEY_VERIFY_PATH) return;
  const assertion = (ctx.body as { response?: { response?: { authenticatorData?: unknown } } })
    ?.response?.response;
  if (!assertionUserVerified(assertion?.authenticatorData))
    throw new APIError("UNAUTHORIZED", { message: "This passkey did not verify who you are." });
});

export function authOptions() {
  // Extra origins that pass Origin/CSRF checks, for a deployment reached under more than one
  // (password login only: passkey rpID stays bound to BETTER_AUTH_URL).
  const trustedOrigins = list(config("TRUSTED_ORIGINS"));
  const clientIpHeader = config("CLIENT_IP_HEADER");
  const trustedProxies = list(config("TRUSTED_PROXIES"));
  // WebAuthn RP derives from BETTER_AUTH_URL (rpID = host), so credentials registered on localhost don't work
  // on a tunnel domain and vice versa.
  const rp = derivePasskeyRp(config("BETTER_AUTH_URL"));
  return {
    baseURL: config("BETTER_AUTH_URL"),
    secret: config("BETTER_AUTH_SECRET"),
    trustedOrigins,
    // Rate limits key on the client's address; behind a proxy only the proxy can say what it is.
    advanced: {
      ipAddress: {
        ...(clientIpHeader ? { ipAddressHeaders: [clientIpHeader] } : {}),
        ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
      },
    },
    database: createAuthAdapter(databaseConnection()),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false, // no email verification when self-hosted
      autoSignIn: true,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7d
      updateAge: 60 * 60 * 24, // 1d
      // cookieCache on: a signed `session_data` cookie hit skips the session SELECT on every server fn.
      // Cost: a session revoked elsewhere stays valid here for up to maxAge; sign-out clears the cookie. If a path
      // needing immediate revocation appears, pass `query: { disableCookieCache: true }` to `getSession`.
      // Re-check this if secondaryStorage is ever configured (upstream cookieCache bug).
      cookieCache: { enabled: true, maxAge: SESSION_COOKIE_CACHE_MAX_AGE_S },
    },
    hooks: { before: requireUserVerification },
    plugins: [
      passkey({
        rpID: rp.rpID,
        rpName: rp.rpName,
        origin: rp.origin,
        // Registration asks for biometrics/PIN (the plugin default "preferred" lets the platform skip it).
        // residentKey stays "preferred": conditional UI needs discoverable credentials, but "required" would
        // exclude some authenticators.
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      }),
      // Session renewal and cookie-cache refresh write Set-Cookie through it; must be last.
      tanstackStartCookies(),
    ],
  } satisfies BetterAuthOptions;
}

const createAuth = () => betterAuth(authOptions());

let authInstance: ReturnType<typeof createAuth> | null = null;

// Built on first use, never at module load, so one drizzle instance serves every request.
export function getAuth() {
  authInstance ??= createAuth();
  return authInstance;
}
