import { betterAuth } from "better-auth";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { sharedAuthOptions } from "./auth-options";

// Session-only instance used by `requireAuth`, authed route handlers and `getSession`: session checks don't need the
// passkey plugin, so only `/api/auth/*` loads it. Shares `sharedAuthOptions()` so both sign sessions identically;
// singletons are built once per process.
function createSessionAuth() {
  return betterAuth({
    ...sharedAuthOptions(),
    plugins: [tanstackStartCookies()], // session renewal / cookie-cache refresh must write Set-Cookie
  });
}

let instance: ReturnType<typeof createSessionAuth> | null = null;

export function getSessionAuth() {
  instance ??= createSessionAuth();
  return instance;
}
