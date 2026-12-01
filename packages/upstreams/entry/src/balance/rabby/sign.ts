/// <reference path="./vendor.d.ts" />

import { Effect } from "effect";
import type { RabbySignature } from "../../../vendor/rabby/sign-patched.cjs";
import { SigningFailure, summaryOf } from "../../runtime/errors";
import { RABBY_CLIENT, RABBY_CLIENT_VERSION } from "./constants";

// Rabby request signing. Unsigned is not a 401 but a rate tier: measured on one IP and endpoint, signed 20 in a row all pass, unsigned gets
// a 429 after 2 requests with no Retry-After and still 429 after 45s. So signing is required, not an optimisation.
// The upstream package is vendored (vendor/rabby/regenerate.mjs) because its UMD wrapper needs `self`, which Node lacks; do not hand-edit it.

// Host fingerprint: in the browser extension it is chrome-extension://<extension id>/bridge.html. It enters the signature computation so it must be
// passed, but upstream does not validate its content today (a random id got 20/20 200s from rabby).
// If upstream starts validating, this is the first thing to break.
// `Math.random()` rather than Effect's `Random`: it is not business randomness, needs no reproducibility, and is called only once at wasm init.
const hostFingerprint = (): string =>
  `chrome-extension://${Math.random().toString(36).slice(2)}/bridge.html`;

type Signer = {
  cattleGsW(params: Record<string, unknown>, method: string, path: string): RabbySignature;
};

// Lazy and loaded once per process: the bundle compiles its wasm synchronously when evaluated, which only accounts that sign should pay for.
let signerPromise: Promise<Signer> | null = null;

type LoadedSigner = Signer & { lW?: (hf?: string) => Promise<unknown> };

const usable = (v: unknown): v is Required<LoadedSigner> =>
  typeof (v as LoadedSigner)?.lW === "function" &&
  typeof (v as LoadedSigner)?.cattleGsW === "function";

async function loadSigner(): Promise<Signer> {
  const mod = await import("../../../vendor/rabby/sign-patched.cjs");
  // The upstream file is UMD; which shape it lands in depends on the bundler: CJS interop gives `default`; evaluated as ESM,
  // `module`/`exports`/`define` are all undefined so it takes the last branch and attaches to `globalThis.RabbySign`. All three are accepted;
  // the `.cjs` filename aims for the first, the other two are a safety net.
  const signer = [
    (mod as { default?: unknown }).default,
    mod,
    (globalThis as { RabbySign?: unknown }).RabbySign,
  ].find(usable);
  if (!signer) {
    throw new Error("rabby-sign: vendored bundle is missing lW/cattleGsW");
  }
  await signer.lW(hostFingerprint());
  return signer;
}

function signer(): Promise<Signer> {
  // A failure is not cached: one failed load must not leave this process unable to sign forever.
  signerPromise ??= loadSigner().catch((err) => {
    signerPromise = null;
    throw err;
  });
  return signerPromise;
}

// Signing header. `params` must equal the query actually sent (it is what is signed; upstream hashes it sorted by key).
// Failures are `SigningFailure`, not transport faults: not being able to sign usually means upstream changed the signing protocol (re-vendor), so retrying is a wasted round trip.
export function signRabbyRequest(
  method: string,
  path: string,
  params: Record<string, unknown>,
): Effect.Effect<Record<string, string>, SigningFailure> {
  return Effect.tryPromise({
    try: async () => {
      const { ts, nonce, version, signature } = (await signer()).cattleGsW(params, method, path);
      return {
        "X-Api-Ts": encodeURIComponent(String(ts)),
        "X-Api-Nonce": encodeURIComponent(nonce),
        "X-Api-Ver": encodeURIComponent(version),
        "X-Api-Sign": encodeURIComponent(signature),
        "X-Client": RABBY_CLIENT,
        "X-Version": RABBY_CLIENT_VERSION,
      };
    },
    catch: (cause) => new SigningFailure({ where: path, cause: summaryOf(cause) }),
  });
}
