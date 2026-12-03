import { getLogger, withContext } from "@logtape/logtape";
import { createMiddleware } from "@tanstack/react-start";
import { getRequestHeaders, setResponseStatus } from "@tanstack/react-start/server";
import { SignedOutError } from "@/lib/core/signed-out";
import { fromValidatorFailure, isUserInputError, prettyCauseOf } from "../errors";
import { getAuth } from "./auth";
import { resolveAuth } from "./auth-session";

const log = getLogger(["folio", "web", "server-fn"]);

// Server function guard: resolves the session and injects userId downstream. Session lookup runs inside
// `.server()` so the client bundle drops it. Every fn touching private data must use it (route guards are UX only).
// `withContext({userId})` tags all downstream logs with userId; uncaught handler errors are logged here with it,
// since TanStack otherwise only serializes them to the client.
export const requireAuth = createMiddleware({ type: "function" }).server(async ({ next }) => {
  const session = await getAuth().api.getSession({ headers: getRequestHeaders() });
  // An Error, not a Response: a thrown Response reaches the client as the call's *result*, so a tab
  // signed out elsewhere would take a Response for its data and retry forever instead of leaving.
  if (!session) {
    setResponseStatus(401);
    throw new SignedOutError();
  }
  const auth = resolveAuth(session);
  return withContext({ userId: auth.userId }, async () => {
    try {
      return await next({ context: auth });
    } catch (thrown) {
      // The handler's input validator runs inside `next`, so its rejections arrive here too.
      const err = fromValidatorFailure(thrown) ?? thrown;
      if (isUserInputError(err)) {
        log.info("input rejected", { error: describe(err) });
        throw err;
      }
      log.error("server fn threw", {
        error: describe(err),
        code: (err as { code?: string })?.code,
      });
      throw err;
    }
  });
});

// The fallback log must show which handler failed and where: a rejected `runEffect` carries only the
// outermost message, while handler names and the call chain live in its `Cause`. So log the pretty
// cause when the rejection came from the runtime (keeps `at createTabPin (...)`), message otherwise.
const describe = (err: unknown): string =>
  prettyCauseOf(err) ?? (err instanceof Error ? err.message : String(err));
