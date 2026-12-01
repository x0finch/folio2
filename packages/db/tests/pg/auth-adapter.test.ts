import { betterAuth } from "better-auth";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createAuthAdapter } from "../../src/pg/connect";
import { account, passkey, session, user } from "../../src/pg/schema/auth";
import { connection, db } from "./harness";

// The identity tables are hand-written, so nothing but a real run tells whether better-auth's Drizzle adapter can use them on Postgres: it writes Dates, booleans and numbers straight into whatever the columns are.

const auth = betterAuth({
  baseURL: "http://localhost",
  secret: "test-secret-test-secret-test-secret",
  database: createAuthAdapter(connection),
  emailAndPassword: { enabled: true, autoSignIn: true },
});

describe("better-auth on the Postgres identity tables", () => {
  it("sign-up writes user, credential and session rows; sign-in reads them back", async () => {
    const before = Date.now();
    const signedUp = await auth.api.signUpEmail({
      body: { email: "Ada@Example.com", password: "correct horse battery", name: "Ada" },
    });
    expect(signedUp.token).toEqual(expect.any(String));

    const [stored] = await db.select().from(user).where(eq(user.email, "ada@example.com"));
    expect(stored).toMatchObject({ name: "Ada", emailVerified: false });
    // Stored as an instant: comes back as the same moment, to the millisecond, whatever the server's time zone.
    expect(stored.createdAt).toBeInstanceOf(Date);
    expect(stored.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(stored.createdAt.getTime()).toBeLessThanOrEqual(Date.now());

    const [credential] = await db.select().from(account).where(eq(account.userId, stored.id));
    expect(credential).toMatchObject({ providerId: "credential" });
    const [live] = await db.select().from(session).where(eq(session.userId, stored.id));
    expect(live.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const signedIn = await auth.api.signInEmail({
      body: { email: "ada@example.com", password: "correct horse battery" },
    });
    expect(signedIn.user.id).toBe(stored.id);
    expect(await db.select().from(session).where(eq(session.userId, stored.id))).toHaveLength(2);
  });

  it("the passkey table takes the plugin's value types and goes with its user", async () => {
    const signedUp = await auth.api.signUpEmail({
      body: { email: "key@example.com", password: "correct horse battery", name: "Key" },
    });
    const createdAt = new Date("2026-01-02T03:04:05.678Z");
    await db.insert(passkey).values({
      id: "pk1",
      name: null,
      publicKey: "pk",
      userId: signedUp.user.id,
      credentialID: "cred",
      counter: 3,
      deviceType: "multiDevice",
      backedUp: true,
      transports: "internal,hybrid",
      createdAt,
      aaguid: null,
    });
    expect(await db.select().from(passkey)).toEqual([
      expect.objectContaining({ counter: 3, backedUp: true, createdAt }),
    ]);

    await db.delete(user).where(eq(user.id, signedUp.user.id));
    expect(await db.select().from(passkey)).toEqual([]);
  });
});
