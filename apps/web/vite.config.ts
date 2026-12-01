import { execSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Vite's host check (DNS-rebinding guard) only allows localhost by default. Extra hosts are
// injected by the launch script (`pnpm dev:tunnel`); named-tunnel domains are private, so not in the repo.
const allowedHosts = [".trycloudflare.com", process.env.DEV_ALLOWED_HOST].filter(
  (host): host is string => !!host,
);

// The dev server runs the app's server code in this process, so it needs the same environment the
// production process gets. Variables already set win; no file is fine (CI, the build).
try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch {}

// Whether the dev server uses https is decided solely by BETTER_AUTH_URL: better-auth checks
// passkey expectedOrigin against the full origin (scheme included), so the scheme must match.
// Localhost only: under `dev:tunnel` TLS terminates at the tunnel, which talks http locally.
const localHttps = () =>
  /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(process.env.BETTER_AUTH_URL ?? "");

// Injected at build time for the settings page footer; APP_VERSION wins, then git, then GITHUB_SHA.
function buildInfo() {
  const sh = (cmd: string) => {
    try {
      return execSync(cmd, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    } catch {
      return "";
    }
  };
  const commit = (process.env.GITHUB_SHA || sh("git rev-parse HEAD")).slice(0, 7) || "unknown";
  // A container build has no .git, so its version is passed in.
  const version = process.env.APP_VERSION || sh("git describe --tags --always --dirty") || commit;
  return { commit, version, builtAt: new Date().toISOString() };
}
const build = buildInfo();

// Stamps the build version into the built sw.js (replaces `__SW_BUILD__`): browsers detect a new
// service worker by byte-diffing sw.js, and normal releases only change /assets hashes.
// public/ isn't in the rollup bundle, so patch it in writeBundle; only the client build has sw.js.
function stampSwVersion(version: string): Plugin {
  return {
    name: "stamp-sw-version",
    apply: "build",
    writeBundle(options) {
      if (!options.dir) return;
      const swPath = join(options.dir, "sw.js");
      let src: string;
      try {
        src = readFileSync(swPath, "utf8");
      } catch {
        return; // no sw.js in this build output
      }
      if (src.includes("__SW_BUILD__")) {
        writeFileSync(swPath, src.replaceAll("__SW_BUILD__", version));
      }
    },
  };
}

// Drizzle's migrator reads SQL files from disk and the bundle no longer sits next to the package
// that owns them, so the build carries its own copy (`server.mjs` points the server at it).
function copyMigrations(): Plugin {
  return {
    name: "copy-migrations",
    apply: "build",
    closeBundle() {
      if (this.environment.name !== "ssr") return;
      cpSync(new URL("../../packages/db/drizzle", import.meta.url), MIGRATIONS_OUT, {
        recursive: true,
      });
    },
  };
}
const MIGRATIONS_OUT = new URL("./dist/migrations", import.meta.url);

const config = defineConfig(({ command }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(build.version),
  },
  resolve: { tsconfigPaths: true },
  server: { allowedHosts },
  // The build's prerender starts a preview server on `localhost` and fetches it over IPv4; where
  // `localhost` resolves to ::1 first (a Docker build), the two miss each other.
  preview: { host: "127.0.0.1" },
  // The built server carries its dependencies, so it runs from `dist/` alone (no node_modules in the
  // image). Not PGlite: it is development-only and finds its wasm next to its own module.
  ssr: { noExternal: command === "build" ? true : undefined, external: ["@electric-sql/pglite"] },
  plugins: [
    // HTTP/2 is the real goal: vite only uses `node:http2` when a cert is configured, and HTTP/1.1's
    // 6-connections-per-host limit makes local timings differ in shape from production.
    // The self-signed cert is untrusted (browser warns once; WebAuthn still works).
    localHttps() && basicSsl(),
    stampSwVersion(build.version),
    copyMigrations(),
    devtools(),
    tailwindcss(),
    // The HTML shell is prerendered once at build (`dist/client/index.html`) and served as a static
    // file for every navigation (`platform/static-files.ts`), so pages never render per request. The
    // prerender calls the built server on the build machine, so the root route must take no server input.
    tanstackStart({ spa: { enabled: true, prerender: { outputPath: "/index" } } }),
    viteReact(),
  ],
}));

export default config;
