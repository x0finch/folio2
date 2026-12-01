import { defineConfig } from "vitest/config";

// Plain Node; each test file gets its own in-process PGlite (tests/harness.ts).
export default defineConfig({
  test: { name: "@folio/db", include: ["tests/**/*.test.ts"] },
});
