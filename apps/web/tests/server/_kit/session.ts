import { getSessionAuth } from "@/lib/server/session/session-auth";
import { sql } from "./database";

// Route handlers authenticate via better-auth `getSession` with no swappable service, so sign up a
// real user and use its Set-Cookie. Goes through `.handler(Request)` because `api.signUpEmail` makes
// `tanstackStartCookies` import a request context absent here.

const ORIGIN = "http://localhost:3000";

export interface SignedIn {
  readonly userId: string;
  readonly cookie: string;
}

/** Deletes any prior user with the same email (cascading their data), signs up, returns the cookie. */
export const signUp = async (email: string): Promise<SignedIn> => {
  await sql('DELETE FROM "user" WHERE email = ?', email);
  const res = await getSessionAuth().handler(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, password: "test-password-123", name: email }),
    }),
  );
  if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { userId: body.user.id, cookie };
};

export const appRequest = (path: string, init: RequestInit = {}, as?: SignedIn): Request => {
  const headers = new Headers(init.headers);
  if (as) headers.set("cookie", as.cookie);
  // Node requires `duplex` to send a streamed body.
  const streamed = init.body instanceof ReadableStream ? { duplex: "half" } : {};
  return new Request(`${ORIGIN}${path}`, { ...init, ...streamed, headers });
};
