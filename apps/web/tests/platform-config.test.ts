import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEPLOYMENT_ENV_NAMES } from "@folio/upstreams";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_KEYS, config, upstreamKeys, validateConfig } from "@/lib/server/platform/config";
import { openDatabase } from "@/lib/server/platform/database";

const SECRET_URL = "postgres://folio:hunter2-db-password@db.internal:5432/folio";
const AUTH_SECRET = "an-auth-secret-that-is-long-enough-000";
const SECRETS_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

const valid = {
  DATABASE_URL: SECRET_URL,
  BETTER_AUTH_SECRET: AUTH_SECRET,
  BETTER_AUTH_URL: "https://folio.example.com",
  SECRETS_KEY,
};

const problemsOf = (env: Record<string, string | undefined>): string => {
  try {
    validateConfig(env);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("validateConfig", () => {
  it("a complete environment passes; optional keys may be absent or blank", () => {
    expect(problemsOf(valid)).toBe("");
    expect(problemsOf({ ...valid, LOG_LEVEL: "", TRUSTED_ORIGINS: "  " })).toBe("");
    expect(problemsOf({ ...valid, DATABASE_POOL_MAX: "20", PORT: "8080", HOST: "127.0.0.1" })).toBe(
      "",
    );
    expect(problemsOf({ ...valid, DATABASE_PREPARE: "false" })).toBe("");
    expect(problemsOf({ ...valid, DATABASE_PREPARE: "true" })).toBe("");
  });

  it("lists every missing required key at once, each with what it should hold", () => {
    const message = problemsOf({});
    expect(message).toMatch(/^Invalid configuration:/);
    for (const key of ["DATABASE_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "SECRETS_KEY"]) {
      expect(message).toMatch(new RegExp(`^ {2}${key}: missing \\(`, "m"));
    }
    expect(message.split("\n")).toHaveLength(5);
  });

  it("a blank required key counts as missing", () => {
    expect(problemsOf({ ...valid, SECRETS_KEY: "" })).toContain("SECRETS_KEY: missing");
  });

  it.each([
    ["DATABASE_URL", "mysql://root@localhost/folio"],
    ["DATABASE_URL", "postgres://"],
    ["BETTER_AUTH_SECRET", "too-short"],
    ["BETTER_AUTH_URL", "folio.example.com"],
    ["BETTER_AUTH_URL", "ftp://folio.example.com"],
    ["SECRETS_KEY", "not base64 at all!"],
    ["SECRETS_KEY", "c2hvcnQ="],
    // 31 bytes: AES-256 needs exactly 32.
    ["SECRETS_KEY", "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw=="],
    // 32 bytes, but base64url: Node's Buffer reads it, the encryption's `atob` would not.
    ["SECRETS_KEY", "-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_s"],
    ["DATABASE_POOL_MAX", "0"],
    ["DATABASE_POOL_MAX", "ten"],
    ["DATABASE_POOL_MAX", "2.5"],
    ["PORT", "70000"],
    ["DATABASE_PREPARE", "no"],
    ["LOG_LEVEL", "warn"],
    ["LOG_PRETTY", "yes"],
    ["NODE_ENV", "prod"],
  ])("%s malformed (%s) is reported by name", (key, value) => {
    expect(problemsOf({ ...valid, [key]: value })).toMatch(
      new RegExp(`^ {2}${key}: malformed \\(`, "m"),
    );
  });

  it("never prints a value, valid or not", () => {
    const message = problemsOf({
      DATABASE_URL: "postgresx://folio:hunter2-db-password@db.internal/folio",
      BETTER_AUTH_SECRET: "leaky-short",
      BETTER_AUTH_URL: "not a url with-a-token-abc123",
      SECRETS_KEY: "c2VjcmV0LWtleS1tYXRlcmlhbA==",
      DATABASE_POOL_MAX: "9999",
    });
    for (const secret of [
      "hunter2",
      "db.internal",
      "leaky-short",
      "token-abc123",
      "c2VjcmV0LWtleS1tYXRlcmlhbA",
      "9999",
    ]) {
      expect(message).not.toContain(secret);
    }
    expect(message.split("\n")).toHaveLength(6);
  });

  it("pglite:// is accepted outside production and refused in it", () => {
    const local = { ...valid, DATABASE_URL: "pglite://.pglite" };
    expect(problemsOf(local)).toBe("");
    expect(problemsOf({ ...local, NODE_ENV: "development" })).toBe("");
    expect(problemsOf({ ...local, NODE_ENV: "production" })).toContain(
      "DATABASE_URL: pglite:// is for development and tests",
    );
  });
});

describe("config", () => {
  it("reads the environment at call time, decoded: numbers are numbers, unset optionals undefined", () => {
    vi.stubEnv("DATABASE_POOL_MAX", "25");
    vi.stubEnv("PORT", "");
    expect(config("DATABASE_POOL_MAX")).toBe(25);
    expect(config("PORT")).toBeUndefined();
    vi.stubEnv("DATABASE_POOL_MAX", "7");
    expect(config("DATABASE_POOL_MAX")).toBe(7);
  });

  it("a bad value throws naming the key, not the value", () => {
    vi.stubEnv("BETTER_AUTH_URL", "nope-with-secret-xyz");
    expect(() => config("BETTER_AUTH_URL")).toThrow(/^config: BETTER_AUTH_URL malformed/);
    expect(() => config("BETTER_AUTH_URL")).not.toThrow(/secret-xyz/);
  });

  it("upstreamKeys exposes only the names upstreams declare", () => {
    vi.stubEnv("COINSTATS_API_KEY", "ck");
    vi.stubEnv("BINANCE_API_BASE", "http://127.0.0.1:9000");
    expect(upstreamKeys().COINSTATS_API_KEY).toBe("ck");
    expect(upstreamKeys().BINANCE_API_BASE).toBe("http://127.0.0.1:9000");
    expect(upstreamKeys()).not.toHaveProperty("SECRETS_KEY");
    expect(upstreamKeys()).not.toHaveProperty("DATABASE_URL");
  });
});

describe(".env.example", () => {
  const ROOT = join(import.meta.dirname, "../../..");
  const namesIn = (text: string, pattern: RegExp) =>
    new Set([...text.matchAll(pattern)].map((match) => match[1]));
  const documented = namesIn(
    readFileSync(join(ROOT, ".env.example"), "utf8"),
    /^#? ?([A-Z][A-Z0-9_]*)=/gm,
  );
  const readByCompose = namesIn(
    readFileSync(join(ROOT, "docker-compose.yml"), "utf8"),
    /\$\{([A-Z][A-Z0-9_]*)/g,
  );
  const readByApp = new Set<string>([...CONFIG_KEYS, ...DEPLOYMENT_ENV_NAMES]);

  it("lists every name the app reads", () => {
    expect([...readByApp].filter((name) => !documented.has(name))).toEqual([]);
  });

  it("lists nothing that neither the app nor compose reads", () => {
    expect(
      [...documented].filter((name) => !readByApp.has(name) && !readByCompose.has(name)),
    ).toEqual([]);
  });
});

describe("openDatabase", () => {
  it("refuses PGlite when NODE_ENV=production, before loading it", async () => {
    vi.stubEnv("DATABASE_URL", "pglite://memory");
    vi.stubEnv("NODE_ENV", "production");
    await expect(openDatabase()).rejects.toThrow(
      "database: pglite:// is for development and tests, not NODE_ENV=production",
    );
  });
});
