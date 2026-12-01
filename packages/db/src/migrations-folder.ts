import { fileURLToPath } from "node:url";

/** Where `drizzle-kit generate` writes (see drizzle.config.ts), resolved from this file so it holds from any working directory. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));
