import { expect, test } from "@playwright/test";
import { addManualAccount, dismissPasskeyPrompt, signUpAndLogin } from "./fixtures/app";

// The manual account drawer's Tokens tab is a third render path of `<TokenRowContent>`.
// A dropped prop silently hides the delta row (looks like "feature absent"), and the chain
// server → query → row → drawer → panel → row is too deep for component tests.
// A manual account opened today has its own deposit as the 24h baseline, so every delta cell
// renders an unchanged `0.00%`.

test.describe("manual account 24h gain", () => {
  test.describe.configure({ timeout: 120_000 });

  test("Tokens row renders the delta instead of vanishing", async ({ page }) => {
    await signUpAndLogin(page);
    await dismissPasskeyPrompt(page);
    await page.goto("/accounts");

    const row = await addManualAccount(page, "E2E Manual");
    await row.click();

    // 2 × 50000
    await expect(page.getByText("$100,000.00").first()).toBeVisible({ timeout: 30_000 });

    // Exactly three delta cells: account list row, drawer header, drawer Tokens row.
    // A dropped prop removes the third, so the count is the bug's exact shape.
    await expect(page.getByText(/(^|\s)0\.00%/)).toHaveCount(3);
  });
});
