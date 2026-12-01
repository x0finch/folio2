#!/usr/bin/env node
// Tests this app on a phone: starts a Cloudflare tunnel + the server and stops both together.
//
//   pnpm dev:tunnel              # dev server, hot reload
//   pnpm dev:tunnel --preview    # built output; much faster on a phone (dev serves ~250 unbundled modules at ~130ms each)
//
// The tunnel's domain reaches the server as two env vars: DEV_ALLOWED_HOST (vite's host allowlist) and BETTER_AUTH_URL (passkey rpID derives from it).
//
// Default is a random trycloudflare domain, which changes each run (rpID changes, so passkeys must be re-registered on the phone). For a fixed one, create a named tunnel (one-off; needs a domain on Cloudflare):
//
//   cloudflared tunnel login && cloudflared tunnel create folio-local
//   cloudflared tunnel route dns folio-local folio-local.<your-domain>
//
// Then pass TUNNEL_NAME=folio-local and TUNNEL_HOSTNAME=https://folio-local.<your-domain> as env vars.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const WEB_ROOT = new URL("..", import.meta.url);
const PORT = process.env.PORT ?? "3000";
const usePreview = process.argv.includes("--preview");

const name = process.env.TUNNEL_NAME;
const hostname = process.env.TUNNEL_HOSTNAME;
if (name && !hostname) {
  console.error(
    `TUNNEL_NAME=${name} also needs TUNNEL_HOSTNAME (the tunnel's full https address).`,
  );
  process.exit(1);
}

const children = [];
let done = false;
function shutdown(code = 0) {
  if (done) return;
  done = true;
  for (const c of children) c.kill("SIGTERM");
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => shutdown(0));

function run(command, args, publicUrl) {
  const child = spawn(command, args, {
    stdio: "inherit",
    cwd: WEB_ROOT,
    env: {
      ...process.env,
      PORT,
      DEV_ALLOWED_HOST: new URL(publicUrl).host,
      BETTER_AUTH_URL: publicUrl,
    },
  });
  children.push(child);
  return child;
}

function startServer(publicUrl) {
  console.log(`\n  ${publicUrl}  ${usePreview ? "(build)" : "(dev)"}`);
  if (!name) console.log("  Random domain: re-register passkeys on the phone");
  console.log("  Ctrl+C to stop (tunnel and server together)\n");

  if (!usePreview) {
    run("pnpm", ["exec", "vite", "dev", "--port", PORT], publicUrl).on("exit", (c) =>
      shutdown(c ?? 0),
    );
    return;
  }
  run("pnpm", ["run", "build"], publicUrl).on("exit", (c) => {
    if (c !== 0) return shutdown(c ?? 1);
    run("pnpm", ["run", "start"], publicUrl).on("exit", (c2) => shutdown(c2 ?? 0));
  });
}

const tunnel = spawn(
  "cloudflared",
  name
    ? ["tunnel", "run", "--url", `http://localhost:${PORT}`, name]
    : ["tunnel", "--url", `http://localhost:${PORT}`, "--no-autoupdate"],
  { stdio: ["ignore", "pipe", "pipe"] },
);
children.push(tunnel);

tunnel.on("error", (err) => {
  console.error(
    err.code === "ENOENT"
      ? "cloudflared not found. Install it: brew install cloudflared"
      : `Failed to start cloudflared: ${err.message}`,
  );
  shutdown(1);
});
tunnel.on("exit", (code) => {
  if (!done && code !== 0) {
    console.error(`cloudflared exited (code ${code}).`);
    shutdown(code ?? 1);
  }
});

if (name) {
  startServer(hostname); // a named tunnel's domain is known; no need to wait for it to print
} else {
  // The quick tunnel prints its random domain in a banner on stderr; the first match is enough.
  let started = false;
  for (const stream of [tunnel.stdout, tunnel.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      const match = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match && !started) {
        started = true;
        startServer(match[0]);
      }
    });
  }
  setTimeout(() => {
    if (!started) {
      console.error(
        "No trycloudflare domain after 60s; run cloudflared on its own to see what it reports.",
      );
      shutdown(1);
    }
  }, 60_000).unref();
}
