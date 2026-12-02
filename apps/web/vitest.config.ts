import viteReact from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

// Standalone config: tests don't load the app's SSR plugin chain from vite.config.ts.
//
// Environment follows the file extension: jsdom costs ~0.5s per test file, so `.test.ts` runs in
// node and only `.test.tsx` (component tests) pays for it. Don't collapse this into one setting.
const shared = {
  globals: true,
  setupFiles: ["./tests/setup.ts"],
  exclude: [...configDefaults.exclude, "tests/server/**"],
};

// Each project needs its own `resolve`: a top-level one isn't inherited, and vite.config.ts
// isn't loaded here.
const resolve = { tsconfigPaths: true };

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        // Pure logic: formatting, aggregation, snapshot shaping. No DOM, no cost.
        plugins: [viteReact()],
        resolve,
        test: { ...shared, name: "logic", environment: "node", include: ["tests/**/*.test.ts"] },
      },
      {
        // Server orchestration on a real database: each file gets its own in-process Postgres
        // (PGlite, tests/server/_kit/database.ts) loaded from an image migrated once per run.
        resolve,
        test: {
          globals: true,
          name: "server",
          environment: "node",
          include: ["tests/server/**/*.test.ts"],
          globalSetup: ["@folio/db/testing/global-setup"],
          setupFiles: ["./tests/server/setup.ts"],
        },
      },
      {
        // Component tests — these actually render, so they get the fake browser.
        plugins: [viteReact()],
        resolve,
        test: { ...shared, name: "dom", environment: "jsdom", include: ["tests/**/*.test.tsx"] },
      },
    ],
  },
});
