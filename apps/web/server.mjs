// Production entry: `node server.mjs` after `pnpm build`. Everything else is in the bundle; this
// file only knows where the build put things.
import { fileURLToPath } from "node:url";
import { start } from "./dist/server/server.js";

try {
  await start({
    clientDir: fileURLToPath(new URL("./dist/client", import.meta.url)),
    migrationsDir: fileURLToPath(new URL("./dist/migrations", import.meta.url)),
  });
} catch (error) {
  // The message only: a start-up failure is a configuration or database problem, not a code path to read.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
