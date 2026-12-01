import { defineConfig } from "vitest/config";

// Root test runner for the library packages; `apps/web` runs its own Vitest (it needs the app's
// `@/` alias and per-extension environments), invoked through `pnpm -r test`.
export default defineConfig({
  test: {
    // Match each package's own config file (any depth) — NOT the dirs, so container-only folders
    // (packages/connectors, packages/upstreams, …) aren't picked up as unnamed, colliding projects.
    projects: ["packages/**/vitest.config.ts"],
    passWithNoTests: true,
  },
});
