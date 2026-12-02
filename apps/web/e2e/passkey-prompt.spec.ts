import { enableLock, lockNow } from "./fixtures/app";
import { expect, test } from "./fixtures/test";

// Only the paths that need a real authenticator or a browser without WebAuthn; the prompt's other
// conditions are pinned by login-page.test.tsx.
test.describe("passkey prompt", () => {
  // Sign up through the UI: the prompt hangs off the form's success path.
  async function signUpThroughForm(page: import("@playwright/test").Page) {
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    await page.goto("/login");
    // A pre-hydration tab click is silently dropped, so retry until the tab switches (idempotent).
    // No client-only request to wait on: one test removes PublicKeyCredential, so autofill never fires.
    await expect(async () => {
      await page.getByRole("tab", { name: /sign up/i }).click();
      await expect(page.getByRole("button", { name: /^sign up$/i })).toBeVisible({ timeout: 500 });
    }).toPass();
    await page.getByLabel(/email/i).fill(`e2e-${suffix}@folio.test`);
    await page.getByLabel(/password/i).fill("e2e-password-1234");
    await page.getByLabel(/password/i).press("Enter");
  }

  test("first sign-up on a capable device → prompt shown", async ({ page, addAuth }) => {
    await addAuth();
    await signUpThroughForm(page);
    await expect(page.getByText(/sign in faster next time/i)).toBeVisible();
  });

  test("device without passkey support → no prompt, straight to home", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "PublicKeyCredential", {
        value: undefined,
        configurable: true,
      });
    });
    await signUpThroughForm(page);

    await expect(page).toHaveURL(/^[^?]*\/(\?.*)?$/);
    await expect(page.getByText(/sign in faster next time/i)).toHaveCount(0);
  });
});

test.describe("session expiry and the lock screen", () => {
  test("locked long enough for the session to expire → passkey still gets in", async ({
    page,
    addAuth,
  }) => {
    await addAuth();
    await enableLock(page);
    await page.goto("/settings");
    await lockNow(page);

    // Simulate an expired session.
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    expect(cookies.length).toBeGreaterThan(0);

    // signIn.passkey recreates the session, so unlocking must not fall back to the password form.
    await page.getByRole("button", { name: /unlock with passkey/i }).click();
    await expect(page.getByRole("switch", { name: /auto-lock/i })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/settings");
  });
});
