// Starts one bench session's process. The app is TypeScript with `@/` paths and workspace
// packages that ship source, so it is loaded through Vite's module runner, as `vite dev` and
// Vitest load it; nothing is built. Started by cli.mjs, never by the app.

import { fileURLToPath } from "node:url";
import { createServer, createServerModuleRunner } from "vite";

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const options = JSON.parse(process.argv[2] ?? "{}");

const vite = await createServer({
  root: webRoot,
  configFile: false,
  logLevel: "error",
  appType: "custom",
  resolve: { tsconfigPaths: true },
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});
const runner = createServerModuleRunner(vite.environments.ssr, { hmr: false });
const { serve } = await runner.import("/bench/daemon.ts");
await serve(options);
await runner.close();
await vite.close();
process.exit(0);
