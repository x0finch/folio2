import { expect, test } from "@playwright/test";
import { dismissPasskeyPrompt, gotoHydrated, signUpAndLogin } from "./fixtures/app";

// The assistant end to end against a fake Anthropic (e2e/fixtures/anthropic-server.mjs): a key goes
// in through Settings, the default comes from the provider's own list, and a message sent on the
// assistant page is answered there. Sending wakes the assistant at once, so no tick is waited for.

test("set up the assistant in Settings, then talk to it", async ({ page }) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);

  await page.goto("/assistant");
  await expect(page.getByText("Add a model key to start your assistant.")).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page).toHaveURL(/\/settings$/);

  await gotoHydrated(page, "/settings");
  const anthropic = page.locator('[data-provider="anthropic"]');
  await anthropic.getByRole("button", { name: "Add" }).click();
  await page.getByLabel("API key").fill("sk-ant-e2e-fake-key-7q2w");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(anthropic.getByText("••••7q2w")).toBeVisible();

  await page.getByRole("combobox", { name: "Default model" }).click();
  await page.getByRole("option", { name: "Fake Claude Large" }).click();
  await expect(page.getByRole("combobox", { name: "Default model" })).toHaveValue(
    "Fake Claude Large",
  );

  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/assistant$/);
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Anything new? ECHO:pineapple");
  await box.press("Enter");
  await expect(page.getByText("Anything new? ECHO:pineapple")).toBeVisible();
  await expect(page.getByText("ECHOED:pineapple")).toBeVisible();
});

test("what it is told is on the memory screen; a private message is kept out of it", async ({
  page,
}) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await gotoHydrated(page, "/settings");
  const anthropic = page.locator('[data-provider="anthropic"]');
  await anthropic.getByRole("button", { name: "Add" }).click();
  await page.getByLabel("API key").fill("sk-ant-e2e-fake-key-m3m0");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("combobox", { name: "Default model" }).click();
  await page.getByRole("option", { name: "Fake Claude Large" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();

  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("I report in euros. REMEMBER:reports-in-EUR ECHO:kept");
  await box.press("Enter");
  await expect(page.getByText("ECHOED:kept")).toBeVisible();

  await page.getByRole("button", { name: "Private mode" }).click();
  await box.fill("Between us. REMEMBER:private-plan ECHO:hush");
  await box.press("Enter");
  const privateReply = page.locator("[data-kind='message']").filter({ hasText: "ECHOED:hush" });
  await expect(privateReply.locator("[data-private]")).toBeVisible();

  await page.getByRole("button", { name: "Memory" }).click();
  const sheet = page.getByRole("dialog", { name: "Memory" });
  await expect(sheet.getByText("reports-in-EUR")).toBeVisible();
  await expect(sheet.getByText("You told it · Normal importance · Permanent")).toBeVisible();
  await expect(sheet.getByText("private-plan")).toHaveCount(0);
});
