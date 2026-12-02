import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // No module-level state or module mocks here: files share one module graph per worker.
    isolate: false,
  },
});
