import { defineConfig } from "vitest/config";

// The Postgres suite: plain Node, each test file on its own in-process PGlite (see harness.ts).
export default defineConfig({
  test: {
    name: "@folio/db/pg",
  },
});
