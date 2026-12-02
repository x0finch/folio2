import { defineConfig } from "vitest/config";

// Per-package config so `vitest run` here doesn't inherit the root `projects` config.
export default defineConfig({
  test: {
    environment: "node",
    // No module-level state or module mocks here: files share one module graph per worker.
    isolate: false,
  },
});
