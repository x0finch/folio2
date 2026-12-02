import { connectPostgres } from "@folio/db";
import { betterAuth } from "better-auth";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attachDatabase } from "@/lib/server/platform/database";
import { authOptions } from "@/lib/server/session/auth";
import { resolveAuth } from "@/lib/server/session/auth-session";
import { derivePasskeyRp, RP_NAME } from "@/lib/server/session/passkey-rp";
import { assertionUserVerified } from "@/lib/server/session/passkey-uv";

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

// Authenticator data: 32 bytes of RP id hash, one flags byte (0x01 present, 0x04 verified), 4 of counter.
const authenticatorData = (flags: number): string =>
  Buffer.from([...new Array<number>(32).fill(7), flags, 0, 0, 0, 1]).toString("base64url");
const PRESENT_ONLY = 0x01;
const PRESENT_AND_VERIFIED = 0x05;

describe("a passkey must verify who is there, not only that someone is", () => {
  it("reads the user-verified flag of an assertion", () => {
    expect(assertionUserVerified(authenticatorData(PRESENT_AND_VERIFIED))).toBe(true);
    expect(assertionUserVerified(authenticatorData(PRESENT_ONLY))).toBe(false);
    expect(assertionUserVerified(Buffer.from([1, 2, 3]).toString("base64url"))).toBe(false);
    expect(assertionUserVerified(undefined)).toBe(false);
  });

  const verify = (flags: number): Promise<Response> =>
    betterAuth(authOptions()).handler(
      new Request("https://folio.example.com/api/auth/passkey/verify-authentication", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://folio.example.com" },
        body: JSON.stringify({
          response: {
            id: "cred",
            rawId: "cred",
            type: "public-key",
            clientExtensionResults: {},
            response: {
              authenticatorData: authenticatorData(flags),
              clientDataJSON: "e30",
              signature: "AA",
            },
          },
        }),
      }),
    );

  it("refuses a sign-in or unlock that only proves presence, before anything else is checked", async () => {
    const res = await verify(PRESENT_ONLY);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ message: "This passkey did not verify who you are." });
  });

  it("lets a verified assertion through to the plugin's own checks", async () => {
    // No challenge cookie was issued, so the plugin itself turns this one down.
    const res = await verify(PRESENT_AND_VERIFIED);
    expect(res.status).toBe(400);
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
