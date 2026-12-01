import { extname } from "node:path";
import { serveStatic } from "srvx/static";

// The client build served by the same process. Navigations get the prerendered shell
// (`index.html`); the app's own routes never touch the disk.

/** Vite's hashed output: the name changes with the content, so a copy never goes stale. */
const HASHED_PREFIX = "/assets/";
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Icons, manifest and the like: stable names, small files. */
const PUBLIC_FILE = "public, max-age=3600";
// The shell names the current hashed files and the service worker is how a browser learns of a new
// build: both must be revalidated on every load, or a deploy never reaches an open install.
const REVALIDATE = "no-cache";
const ALWAYS_REVALIDATED = new Set(["/sw.js"]);

const SHELL = "/index.html";

/** Paths the application answers itself; everything else is a file or the shell. */
const APP_PREFIXES = ["/api/", "/_serverFn/"];

const cacheControlFor = (path: string): string => {
  if (path.startsWith(HASHED_PREFIX)) return IMMUTABLE;
  if (path.endsWith(".html") || ALWAYS_REVALIDATED.has(path)) return REVALIDATE;
  return PUBLIC_FILE;
};

/**
 * The response for a static request, or undefined when the application should answer.
 * A path with an extension that matches no file is a 404, never the shell: a missing script
 * answered with HTML fails in the browser as a syntax error.
 */
export function createStaticFiles(clientDir: string) {
  const files = serveStatic({ dir: clientDir });
  const missing = new Response(null, { status: 404 });

  const fileAt = async (request: Request, path: string): Promise<Response | undefined> => {
    const response = await files(request, () => missing);
    if (response === missing) return undefined;
    response.headers.set("cache-control", cacheControlFor(path));
    response.headers.set("x-content-type-options", "nosniff");
    return response;
  };

  return async (request: Request): Promise<Response | undefined> => {
    if (request.method !== "GET" && request.method !== "HEAD") return undefined;
    const url = new URL(request.url);
    const path = url.pathname;
    if (APP_PREFIXES.some((prefix) => path.startsWith(prefix))) return undefined;

    const file = await fileAt(request, path === "/" ? SHELL : path);
    if (file) return file;
    if (extname(path) !== "") {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    url.pathname = SHELL;
    return fileAt(new Request(url, request), SHELL);
  };
}
