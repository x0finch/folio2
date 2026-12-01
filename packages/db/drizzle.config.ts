import { defineConfig } from "drizzle-kit";

// Only `generate` is used (schema/dialect/out); migrations are applied from code by `src/migrate.ts`.
export default defineConfig({
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dialect: "postgresql",
});
