import { getLogger } from "@logtape/logtape";
import { withDefaultNoStore } from "./cache-headers";
import { configureLogging } from "./log";

const webLog = getLogger(["folio", "web"]);

/** Wraps the framework's fetch handler; the single exit every HTTP response leaves through. */
export async function serveRequest(
  request: Request,
  handle: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  await configureLogging();
  try {
    // The CF edge cache key ignores Cookie, so one missed header would serve one user's page to
    // another. Default no-store lives on this single exit so new routes are safe by default.
    return withDefaultNoStore(await handle(request));
  } catch (err) {
    // Non-server-fn paths (SSR/loaders) bypass requireAuth logging. Pathname only: no query.
    webLog.error("fetch handler threw", {
      path: new URL(request.url).pathname,
      error: err instanceof Error ? err.message : String(err),
      code: (err as { code?: string })?.code,
    });
    throw err;
  }
}
