import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runEffect } from "@/lib/server/runtime";

// Every server fn must authenticate (`requireAuth`) and run through `runEffect`, which supplies the
// user; a chain missing either would read or write with no user scope.

const SERVER = join(import.meta.dirname, "../src/lib/server");

/** Legitimate exceptions, by export name, with what they skip and why. */
const EXEMPT: Record<string, { requireAuth: boolean; runEffect: boolean; why: string }> = {
  getSession: {
    requireAuth: false,
    runEffect: false,
    why: "answers whether there is a session at all, so it can't require one",
  },
  getProviderKeyStatus: {
    requireAuth: true,
    runEffect: false,
    why: "reads only which deployment keys are set; needs no services or user",
  },
};

interface Chain {
  file: string;
  name: string;
  source: string;
}

// From `createServerFn(` to the end of its call chain: the first `;` back at bracket depth zero.
const chainAt = (source: string, start: number): string => {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    else if (ch === ";" && depth === 0) return source.slice(start, i);
  }
  return source.slice(start);
};

const serverFnChains = (): Chain[] =>
  readdirSync(SERVER, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((dir) => {
      const file = join(dir.name, "index.ts");
      let source: string;
      try {
        source = readFileSync(join(SERVER, file), "utf8");
      } catch {
        return [];
      }
      return [...source.matchAll(/export const (\w+) = (createServerFn\()/g)].map((m) => ({
        file,
        name: m[1],
        source: chainAt(source, (m.index ?? 0) + m[0].length - m[2].length),
      }));
    });

describe("server fn chains", () => {
  const chains = serverFnChains();

  it("each uses requireAuth and runEffect, unless exempt", () => {
    expect(chains.length).toBeGreaterThan(0);
    const offenders = chains.flatMap(({ file, name, source }) => {
      const needs = EXEMPT[name] ?? { requireAuth: true, runEffect: true };
      const problems = [
        needs.requireAuth && !/\.middleware\(\[[^\]]*\brequireAuth\b/.test(source)
          ? "requireAuth"
          : null,
        needs.runEffect && !/\.handler\(runEffect(Json)?\(/.test(source) ? "runEffect" : null,
      ].filter((p) => p !== null);
      return problems.length > 0 ? [`${file} ${name}: missing ${problems.join(", ")}`] : [];
    });
    expect(offenders).toEqual([]);
  });

  it("every exemption still names a server fn", () => {
    const names = new Set(chains.map((c) => c.name));
    expect(Object.keys(EXEMPT).filter((name) => !names.has(name))).toEqual([]);
  });

  it("runEffect refuses a call that reached it without a user", async () => {
    const handler = runEffect(function unauthenticated() {
      throw new Error("must not run");
    });
    const context = {} as { userId: string };
    await expect(handler({ data: undefined, context })).rejects.toThrow(
      "unauthenticated: no authenticated user",
    );
  });
});
