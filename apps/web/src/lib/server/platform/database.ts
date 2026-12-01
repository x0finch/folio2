import { env } from "cloudflare:workers";
import type { DbEnv } from "@folio/db";

/** What `@folio/db` connects with; one handle per call, nothing cached across requests. */
export const databaseConnection = (): DbEnv => env;
