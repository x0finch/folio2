import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The app runs as one Node process; nothing may quietly depend on the Workers runtime again.
// Scans every tracked file in the repository, not only this app.
const ROOT = join(import.meta.dirname, "../../..");

const WORKERS_MODULES =
  /["'](cloudflare:[a-z-]+|@cloudflare\/(workers-types|vite-plugin|vitest-pool-workers)|wrangler)["']/;

/** Files allowed to name those modules: this test, and generated or vendored text nobody imports. */
const EXEMPT = new Set(["apps/web/tests/platform-seam.test.ts", "pnpm-lock.yaml"]);

const SCANNED = /\.(ts|tsx|mts|cts|js|mjs|cjs|json|jsonc)$/;

// Tracked plus new-but-not-ignored files, so a file is checked before its first commit.
const repoFiles = (): string[] =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((file) => SCANNED.test(file))
    .filter((file) => !EXEMPT.has(file));

const read = (file: string): string | undefined => {
  try {
    return readFileSync(join(ROOT, file), "utf8");
  } catch {
    return undefined; // deleted in the working tree
  }
};

describe("no Workers runtime", () => {
  it("scans the repository", () => {
    const files = repoFiles();
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain("apps/web/src/server.ts");
    expect(files).toContain("packages/db/src/index.ts");
  });

  it("no file imports or depends on a Workers module", () => {
    const offenders = repoFiles().filter((file) => WORKERS_MODULES.test(read(file) ?? ""));
    expect(offenders).toEqual([]);
  });

  it("self-test: the pattern catches what it is meant to", () => {
    expect(WORKERS_MODULES.test('import { env } from "cloudflare:workers";')).toBe(true);
    expect(WORKERS_MODULES.test('import { env } from "cloudflare:test";')).toBe(true);
    expect(WORKERS_MODULES.test('"@cloudflare/workers-types": "catalog:"')).toBe(true);
    expect(WORKERS_MODULES.test('"wrangler": "catalog:"')).toBe(true);
    expect(WORKERS_MODULES.test("starts a Cloudflare tunnel (cloudflared)")).toBe(false);
  });
});
