import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStaticFiles } from "@/lib/server/platform/static-files";

// The static half of the server against a throwaway client directory shaped like `dist/client`.

let root: string;
let dir: string;
let serve: ReturnType<typeof createStaticFiles>;

const get = (path: string, init: RequestInit = {}) =>
  serve(new Request(`http://folio.test${path}`, init));

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "folio-static-"));
  // Beside the client directory, where a path that climbs out would land.
  writeFileSync(join(root, "secret.txt"), "not for the browser");
  dir = join(root, "client");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>shell</title>");
  writeFileSync(join(dir, "offline.html"), "<!doctype html><title>offline</title>");
  writeFileSync(join(dir, "assets", "index-abc123.js"), "console.log(1)");
  writeFileSync(join(dir, "sw.js"), "self.addEventListener('fetch', () => {})");
  writeFileSync(join(dir, "manifest.json"), "{}");
  serve = createStaticFiles(dir);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("static files", () => {
  it("hashed assets are cached for a year, immutable", async () => {
    const res = await get("/assets/index-abc123.js");
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("text/javascript");
    expect(res?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res?.text()).toBe("console.log(1)");
  });

  it("a missing asset is a 404, never the shell", async () => {
    const res = await get("/assets/index-gone.js");
    expect(res?.status).toBe(404);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(await res?.text()).toBe("");
  });

  it("navigations get the shell, revalidated on every load", async () => {
    for (const path of ["/", "/login", "/accounts", "/some/deep/page?portfolio=p1"]) {
      const res = await get(path);
      expect(res?.status, path).toBe(200);
      expect(res?.headers.get("content-type"), path).toBe("text/html");
      expect(res?.headers.get("cache-control"), path).toBe("no-cache");
      expect(await res?.text(), path).toContain("<title>shell</title>");
    }
  });

  it("the service worker and other html are revalidated; other public files are cached briefly", async () => {
    expect((await get("/sw.js"))?.headers.get("cache-control")).toBe("no-cache");
    expect((await get("/offline.html"))?.headers.get("cache-control")).toBe("no-cache");
    expect((await get("/manifest.json"))?.headers.get("cache-control")).toBe(
      "public, max-age=3600",
    );
  });

  it("the application's own paths are not touched, whatever is on disk", async () => {
    expect(await get("/api/health")).toBeUndefined();
    expect(await get("/api/logo/token/x.png")).toBeUndefined();
    expect(await get("/_serverFn/abc")).toBeUndefined();
  });

  it("only GET and HEAD are static: a POST goes to the application", async () => {
    expect(await get("/", { method: "POST" })).toBeUndefined();
    expect((await get("/manifest.json", { method: "HEAD" }))?.status).toBe(200);
  });

  it("a path cannot climb out of the client directory", async () => {
    for (const path of ["/..%2fsecret.txt", "/assets/..%2f..%2fsecret.txt", "/%2e%2e/secret.txt"]) {
      const res = await get(path);
      expect(res?.status, path).not.toBe(200);
      expect(await res?.text(), path).not.toContain("not for the browser");
    }
  });
});
