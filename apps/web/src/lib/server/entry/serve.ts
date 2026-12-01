import { getLogger } from "@logtape/logtape";
import { ensureBackground } from "@/lib/server/platform/process";
import { withDefaultNoStore } from "./cache-headers";
import { configureLogging } from "./log";

const webLog = getLogger(["folio", "web"]);

// The build prerenders the shell by calling this handler on the build machine, where there is no
// database and must be no need for one. The framework sets this variable for that run.
const isPrerendering = (): boolean => process.env.TSS_PRERENDERING === "true";

/** Wraps the framework's fetch handler; the single exit every application response leaves through. */
export async function serveRequest(
  request: Request,
  handle: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  // Already running under `start`; under the dev server the first request is what starts it.
  if (!isPrerendering()) await ensureBackground();
  await configureLogging();
  try {
    // A proxy or CDN in front keys its cache by URL, not Cookie, so one missed header would serve
    // one user's data to another. Default no-store lives on this single exit so new routes are safe by default.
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
