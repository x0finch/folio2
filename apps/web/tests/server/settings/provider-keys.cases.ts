import { afterEach, describe, expect, it, vi } from "vitest";
import { handleGetProviderKeyStatus } from "@/lib/server/settings/provider-keys";

describe("settings/provider-keys", () => {
  // This handler needs no services (it only reads env flags), so it's called directly.

  const withKeys = (patch: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(patch)) vi.stubEnv(k, v);
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("getProviderKeyStatus", () => {
    const status = (zerion: boolean, coinstats: boolean) => [
      { key: "ZERION_API_KEY", label: "Zerion", configured: zerion },
      { key: "COINSTATS_API_KEY", label: "CoinStats", configured: coinstats },
    ];

    it("both configured → both true", () => {
      withKeys({ ZERION_API_KEY: "zk", COINSTATS_API_KEY: "ck" });

      expect(handleGetProviderKeyStatus()).toEqual(status(true, true));
    });

    it("one configured → one true, one false", () => {
      withKeys({ ZERION_API_KEY: "zk", COINSTATS_API_KEY: undefined });

      expect(handleGetProviderKeyStatus()).toEqual(status(true, false));
    });

    it("empty string in env → not configured", () => {
      withKeys({ ZERION_API_KEY: "", COINSTATS_API_KEY: "" });

      expect(handleGetProviderKeyStatus()).toEqual(status(false, false));
    });

    it("returns booleans only; no character of the key leaks", () => {
      // Asserts the value type, not just truthiness, so returning e.g. a key prefix as a hint fails.
      withKeys({ ZERION_API_KEY: "super-secret-zerion", COINSTATS_API_KEY: "super-secret-cs" });

      const out = handleGetProviderKeyStatus();

      expect(out.map((k) => typeof k.configured)).toEqual(["boolean", "boolean"]);
      expect(JSON.stringify(out)).not.toContain("super-secret");
    });
  });
});
