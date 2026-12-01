import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { serveRequest } from "./lib/server/entry/serve";
import { type StartOptions, start as startProcess } from "./lib/server/platform/process";

// The build's server entry. The default export is the framework's fetch handler (what the dev
// server and the build-time prerender call); `start` is what `server.mjs` runs in production.

const serverEntry = createServerEntry({
  fetch: (request) => serveRequest(request, (req) => handler.fetch(req)),
});

export default serverEntry;

export const start = (options: StartOptions): Promise<void> =>
  startProcess((request) => serverEntry.fetch(request), options);
