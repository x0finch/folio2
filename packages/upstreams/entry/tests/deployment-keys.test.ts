import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REQUIRED_DEPLOYMENT_KEYS, UPSTREAMS } from "../src/deployment-keys";

const SRC = join(import.meta.dirname, "../src");

const definitionsIn = (dir: string): number =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(dir, file), "utf8").match(/= defineUpstream\(/g)?.length ?? 0)
    .reduce((a, b) => a + b, 0);

describe("deployment keys", () => {
  it("UPSTREAMS holds every upstream defined in the package, once", () => {
    const ids = UPSTREAMS.map((u) => u.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(definitionsIn(SRC)).toBe(UPSTREAMS.length);
  });

  it("lists only required keys: optional ones (CoinGecko's) and per-account creds stay out", () => {
    expect(REQUIRED_DEPLOYMENT_KEYS).toEqual([
      { key: "ZERION_API_KEY", label: "Zerion" },
      { key: "COINSTATS_API_KEY", label: "CoinStats" },
    ]);
  });
});
