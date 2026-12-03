/**
 * A server fn refused the request because there is no session (signed out in another tab or device,
 * or expired). Its own class so the client can tell it from a failure worth retrying: the only way
 * on is the sign-in page.
 */
export class SignedOutError extends Error {
  constructor() {
    super("Signed out");
    this.name = "SignedOutError";
  }
}

export const isSignedOut = (error: unknown): boolean => error instanceof SignedOutError;
