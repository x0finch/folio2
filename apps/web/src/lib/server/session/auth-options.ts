import { createAuthAdapter } from "@folio/db";
import type { BetterAuthOptions } from "better-auth";
import { config } from "@/lib/server/platform/config";
import { databaseConnection } from "@/lib/server/platform/database";

// Shared by the full auth instance (`auth.ts`) and the session-only one (`session-auth.ts`): session signing,
// cookie name and lifetime must match exactly. Only `plugins` differ; never import passkey here.

// Equals better-auth's default; see `cookieCache` below.
const SESSION_COOKIE_CACHE_MAX_AGE_S = 5 * 60;

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

export function sharedAuthOptions() {
  // Extra origins that pass Origin/CSRF checks, for a deployment reached under more than one
  // (password login only: passkey rpID stays bound to BETTER_AUTH_URL).
  const trustedOrigins = list(config("TRUSTED_ORIGINS"));
  const clientIpHeader = config("CLIENT_IP_HEADER");
  const trustedProxies = list(config("TRUSTED_PROXIES"));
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
  } satisfies BetterAuthOptions;
}
