// Regenerates vendor/sign-patched.cjs. The patch is applied by this script, not by hand: run it when upstream releases a new version,
// and never hand-edit sign-patched.cjs.
// Why patch at all: the upstream UMD wrapper attaches to `self`, which Node does not define. Everything else runs as published:
// without a `window` the bundle compiles its inline wasm at module evaluation, which Node allows.
// Usage (from packages/upstreams/entry): node vendor/rabby/regenerate.mjs [version]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = "@rabby-wallet/rabby-sign";
const VERSION = process.argv[2] ?? "0.4.1";
const ENTRY = "package/umd/sign-wasm-rabby.js";

// Each replacement must hit exactly once, so an upstream shape change breaks here rather than silently producing an unusable bundle.
const PATCHES = [["}(self,", "}(globalThis,"]];

const here = dirname(fileURLToPath(import.meta.url));
const work = mkdtempSync(join(tmpdir(), "rabby-sign-"));

console.log(`fetching ${PKG}@${VERSION} …`);
execFileSync("npm", ["pack", `${PKG}@${VERSION}`, "--pack-destination", work], {
  stdio: ["ignore", "ignore", "inherit"],
});
const tgz = execFileSync("ls", [work]).toString().trim().split("\n")[0];
execFileSync("tar", ["xzf", join(work, tgz), "-C", work, ENTRY]);

let out = readFileSync(join(work, ENTRY), "utf8");
for (const [from, to] of PATCHES) {
  const hits = out.split(from).length - 1;
  if (hits !== 1) throw new Error(`patch point ${JSON.stringify(from)} hit ${hits} times, expected 1`);
  out = out.split(from).join(to);
}
writeFileSync(join(here, "sign-patched.cjs"), out);

const sha = createHash("sha256").update(out).digest("hex").slice(0, 16);
console.log(`sign-patched.cjs    ${out.length} bytes  sha256:${sha}`);
console.log(`source ${PKG}@${VERSION}`);
