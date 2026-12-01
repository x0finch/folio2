import { defineConfig } from "drizzle-kit";

// Only `generate` is used (schema/dialect/out); migrations are applied from code by `src/pg/migrate.ts`.
export default defineConfig({
  schema: "./src/pg/schema/index.ts",
  out: "./drizzle-pg",
  dialect: "postgresql",
});
