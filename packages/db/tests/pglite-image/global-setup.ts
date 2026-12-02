import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { TestProject } from "vitest/node";
import { connectPglite, migratePglite } from "../../src/pglite";

// Vitest globalSetup: migrates one PGlite per run from the real migrations and dumps its data
// directory; each test file loads the dump (~0.3s) instead of booting and migrating (~1.5s).
export default async function provideMigratedPgliteImage(project: TestProject) {
  if (process.env.FOLIO_TEST_POSTGRES_URL) return;
  const pg = new PGlite();
  await migratePglite(connectPglite(pg));
  // Uncompressed: every file pays the decompression otherwise.
  const image = await pg.dumpDataDir("none");
  await pg.close();
  const dir = await mkdtemp(join(tmpdir(), "folio-pglite-"));
  const file = join(dir, "migrated.tar");
  await writeFile(file, new Uint8Array(await image.arrayBuffer()));
  project.provide("migratedPgliteImage", file);
  return () => rm(dir, { recursive: true, force: true });
}
