import { defineConfig } from "vitest/config";

// Plain Node; each test file gets its own in-process PGlite (tests/harness.ts), loaded from an image
// migrated once per run.
export default defineConfig({
  test: {
    name: "@folio/db",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/pglite-image/global-setup.ts"],
  },
});
