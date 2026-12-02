import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { REQUIRED_DEPLOYMENT_KEYS, UPSTREAMS } from "../src/deployment-keys";
import { defineUpstream } from "../src/runtime/define";
import { httpStub, jsonResponse as json, runClient } from "../src/runtime/testing";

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

  it("a missing key fails as auth before any request", async () => {
    const acme = defineUpstream({
      id: "acme",
      label: "Acme",
      base: "https://api.acme.test",
      keys: ["ACME_KEY"],
    });
    const stub = httpStub(() => json({}));
    const err = await runClient(stub, Effect.flip(acme.connect({})));
    expect(err._tag).toBe("UpstreamAuthError");
    expect(err.message).toBe("acme auth at (config)");
    expect(stub.calls).toHaveLength(0);
  });

  it("hosts sharing the base override declare it once", () => {
    const shared = defineUpstream({
      id: "shared",
      label: "Shared",
      base: "https://a.shared.test",
      baseOverride: "SHARED_BASE",
      hosts: { b: { base: "https://b.shared.test", baseOverride: "SHARED_BASE" } },
    });
    expect(shared.envNames).toEqual(["SHARED_BASE"]);
  });
});
