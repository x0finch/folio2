import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";

// A JavaScript engine compiled to WebAssembly, loaded once per process. Code run in it sees only
// what it is handed: no network, no files, no process, no host objects. The single-file variant
// carries its wasm inline, so the server build needs no separate asset.

export interface SandboxLimits {
  readonly millis: number;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

export type SandboxOutcome =
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly error: string };

let engine: Promise<QuickJSWASMModule> | undefined;
const loadEngine = (): Promise<QuickJSWASMModule> => {
  engine ??= newQuickJSWASMModuleFromVariant(variant);
  return engine;
};

const messageOf = (dumped: unknown): string => {
  if (typeof dumped === "object" && dumped !== null) {
    const { name, message } = dumped as { name?: unknown; message?: unknown };
    if (typeof message === "string")
      return typeof name === "string" ? `${name}: ${message}` : message;
  }
  return String(dumped);
};

/**
 * Evaluates `source`, which must leave a string (JSON) as its completion value, in a fresh context
 * with the given limits. A deadline is read from `performance.now`, which a fake `Date` cannot stop.
 */
export const runSandboxed = async (
  source: string,
  limits: SandboxLimits,
): Promise<SandboxOutcome> => {
  const quickjs = await loadEngine();
  const runtime = quickjs.newRuntime();
  try {
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(limits.stackBytes);
    const deadline = performance.now() + limits.millis;
    runtime.setInterruptHandler(() => performance.now() > deadline);
    const context = runtime.newContext();
    try {
      const result = context.evalCode(source, "compute.js");
      if (result.error) {
        const dumped = context.dump(result.error);
        result.error.dispose();
        const error = messageOf(dumped);
        return {
          ok: false,
          error:
            error === "InternalError: interrupted"
              ? `stopped after ${limits.millis} ms`
              : error === "InternalError: out of memory"
                ? `stopped: more than ${Math.round(limits.memoryBytes / 1_048_576)} MB of memory`
                : error,
        };
      }
      const value = context.dump(result.value);
      result.value.dispose();
      return typeof value === "string"
        ? { ok: true, json: value }
        : { ok: false, error: "the script returned nothing that can be written as JSON" };
    } finally {
      context.dispose();
    }
  } finally {
    runtime.dispose();
  }
};
