import { connectPostgres } from "@folio/db";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attachDatabase } from "@/lib/server/platform/database";
import { sharedAuthOptions } from "@/lib/server/session/auth-options";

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

describe("sign-in rate limits key on the client behind a proxy", () => {
  it("reads the client address from the header the deployment names", () => {
    vi.stubEnv("CLIENT_IP_HEADER", "x-real-ip");
    vi.stubEnv("TRUSTED_PROXIES", "10.0.0.2, 10.0.1.0/24");
    expect(sharedAuthOptions().advanced.ipAddress).toEqual({
      ipAddressHeaders: ["x-real-ip"],
      trustedProxies: ["10.0.0.2", "10.0.1.0/24"],
    });
  });

  it("keeps better-auth's defaults when nothing is configured", () => {
    expect(sharedAuthOptions().advanced.ipAddress).toEqual({});
  });
});
