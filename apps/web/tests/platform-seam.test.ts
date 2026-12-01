import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The Cloudflare platform is reachable only through `lib/server/platform/` and the worker entry.
// Anything else touching it would have to be found again when the host changes.
const SRC = join(import.meta.dirname, "../src");

const ALLOWED_DIR = "lib/server/platform/";
const ALLOWED_FILES = ["server.ts"];

const PLATFORM_MODULES = /cloudflare:workers|@cloudflare\/workers-types/;
// Ambient names from `wrangler types`: usable without an import, so matched by name.
const PLATFORM_GLOBALS =
  /\b(Cloudflare\.Env|ExecutionContext|ScheduledController|DurableObject\w*|D1Database|caches\.(open|default))\b/;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

const outsideSeam = () =>
  sourceFiles(SRC)
    .map((path) => ({ path, file: relative(SRC, path).replaceAll("\\", "/") }))
    .filter(({ file }) => !file.startsWith(ALLOWED_DIR) && !ALLOWED_FILES.includes(file));

const offenders = (pattern: RegExp): string[] =>
  outsideSeam()
    .filter(({ path }) => pattern.test(readFileSync(path, "utf8")))
    .map(({ file }) => file);

describe("platform seam", () => {
  it("scans the app source and the seam exists", () => {
    const all = sourceFiles(SRC).map((path) => relative(SRC, path).replaceAll("\\", "/"));
    expect(outsideSeam().length).toBeGreaterThan(100);
    expect(all.some((file) => file.startsWith(ALLOWED_DIR))).toBe(true);
    for (const file of ALLOWED_FILES) expect(all).toContain(file);
  });

  it("no file outside the seam names a Cloudflare module, not even in a comment", () => {
    expect(offenders(PLATFORM_MODULES)).toEqual([]);
  });

  it("no file outside the seam uses a Cloudflare ambient type or global", () => {
    expect(offenders(PLATFORM_GLOBALS)).toEqual([]);
  });

  it("self-test: the patterns catch what they are meant to", () => {
    expect(PLATFORM_MODULES.test('import { env } from "cloudflare:workers";')).toBe(true);
    expect(
      PLATFORM_MODULES.test('import type { D1Database } from "@cloudflare/workers-types";'),
    ).toBe(true);
    expect(PLATFORM_GLOBALS.test("ctx: DurableObjectState")).toBe(true);
    expect(PLATFORM_GLOBALS.test("await caches.open(name)")).toBe(true);
    expect(PLATFORM_GLOBALS.test("comes from other caches.")).toBe(false);
  });
});
