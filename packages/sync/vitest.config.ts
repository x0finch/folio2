import { defineConfig } from "vitest/config";

// Per-package config so `vitest run` here uses its own settings instead of
// inheriting the root `projects` config. Pure node env: the orchestrator takes
// db ops as injected deps, so no database is needed here.
export default defineConfig({
  test: {
    environment: "node",
    // No module-level state or module mocks here: files share one module graph per worker.
    isolate: false,
  },
});
