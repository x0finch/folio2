import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { inject } from "vitest";

// Set by `global-setup.ts`: the path of this run's migrated data directory dump.
declare module "vitest" {
  export interface ProvidedContext {
    migratedPgliteImage: string;
  }
}

/** A fresh in-process Postgres with every migration applied, from this run's image (`global-setup.ts`). */
export const openMigratedPglite = async (): Promise<PGlite> => {
  const image = inject("migratedPgliteImage");
  if (!image)
    throw new Error("no migrated PGlite image: add pglite-image/global-setup.ts to globalSetup");
  return new PGlite({ loadDataDir: new Blob([await readFile(image)]) });
};
