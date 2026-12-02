import { connectPostgres } from "@folio/db";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attachDatabase } from "@/lib/server/platform/database";
import { authOptions } from "@/lib/server/session/auth";
import { resolveAuth } from "@/lib/server/session/auth-session";
import { derivePasskeyRp, RP_NAME } from "@/lib/server/session/passkey-rp";

beforeAll(() => {
  // The pool connects lazily; building the options never dials it.
  attachDatabase(connectPostgres("postgres://unreachable.invalid/none"));
  vi.stubEnv("BETTER_AUTH_URL", "https://folio.example.com");
  vi.stubEnv("BETTER_AUTH_SECRET", "an-auth-secret-that-is-long-enough-000");
});

afterEach(() => {
  vi.stubEnv("CLIENT_IP_HEADER", "");
  vi.stubEnv("TRUSTED_PROXIES", "");
});

describe("resolveAuth (session guard)", () => {
  it("throws a 401 Response when there is no session", () => {
    let caught: unknown;
    try {
      resolveAuth(null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(401);
  });

  it("derives userId only from the validated session", () => {
    const ctx = resolveAuth({
      user: { id: "u1", email: "a@b.com" },
      session: { id: "s1", userId: "u1" },
    });
    expect(ctx.userId).toBe("u1");
    expect(Object.keys(ctx)).toEqual(["userId"]);
  });
});

describe("sign-in rate limits key on the client behind a proxy", () => {
  it("reads the client address from the header the deployment names", () => {
    vi.stubEnv("CLIENT_IP_HEADER", "x-real-ip");
    vi.stubEnv("TRUSTED_PROXIES", "10.0.0.2, 10.0.1.0/24");
    expect(authOptions().advanced.ipAddress).toEqual({
      ipAddressHeaders: ["x-real-ip"],
      trustedProxies: ["10.0.0.2", "10.0.1.0/24"],
    });
  });

  it("keeps better-auth's defaults when nothing is configured", () => {
    expect(authOptions().advanced.ipAddress).toEqual({});
  });
});

// WebAuthn RP derivation: rpID = host (no port/scheme), origin = full origin (with port). Each
// self-hosted instance follows its own BETTER_AUTH_URL.
describe("derivePasskeyRp", () => {
  it("local dev: rpID drops the port, origin keeps it", () => {
    const rp = derivePasskeyRp("http://localhost:3000");
    expect(rp.rpID).toBe("localhost"); // rpID excludes the port (WebAuthn spec)
    expect(rp.origin).toBe("http://localhost:3000"); // origin keeps the port, like the browser's
    expect(rp.rpName).toBe(RP_NAME);
  });

  it("path / trailing slash -> still only host and origin", () => {
    const rp = derivePasskeyRp("https://folio.example.com/app/");
    expect(rp.rpID).toBe("folio.example.com");
    expect(rp.origin).toBe("https://folio.example.com"); // origin excludes the path
  });
});
