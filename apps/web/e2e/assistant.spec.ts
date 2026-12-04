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
  const anthropic = page.locator('#assistant-settings [data-provider="anthropic"]');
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

test("what it is told is on its memory page; a private message is kept out of it", async ({
  page,
}) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await gotoHydrated(page, "/settings");
  const anthropic = page.locator('#assistant-settings [data-provider="anthropic"]');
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

  await page.getByRole("tab", { name: "Tasks" }).click();
  await expect(page.locator("[data-view='tasks']")).toBeVisible();
  await page.getByRole("tab", { name: "Made" }).click();
  await expect(page.locator("[data-view='make']")).toBeVisible();

  await gotoHydrated(page, "/settings");
  const memory = page.locator("[data-slot='assistant-memory']");
  await expect(memory.getByText("- reports-in-EUR")).toBeVisible();
  await expect(memory.getByText("private-plan")).toHaveCount(0);

  // An edit of the owner's and the text the assistant wrote before it are both kept: the earlier
  // one comes back with one click.
  await memory.getByRole("button", { name: "Edit" }).click();
  await memory.getByRole("textbox", { name: "Memory" }).fill("Reports in dollars.");
  await memory.getByRole("button", { name: "Save" }).click();
  await expect(memory.getByText("Reports in dollars.")).toBeVisible();
  await memory.getByRole("button", { name: "History" }).click();
  const versions = memory.locator("[data-version]");
  await expect(versions).toHaveCount(2);
  await expect(versions.first()).toContainText("you · current");
  await expect(versions.last()).toContainText("the assistant");
  await page.screenshot({ path: test.info().outputPath("memory-history.png"), fullPage: true });
  await versions.last().getByRole("button", { name: "Restore" }).click();
  await expect(versions).toHaveCount(3);
  await expect(memory.getByText("- reports-in-EUR").first()).toBeVisible();
  await expect(memory.getByText("Reports in dollars.")).toHaveCount(0);
});

test("what a run did shows in the thread, and the line it pinned is on the overview", async ({
  page,
}) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await gotoHydrated(page, "/settings");
  const anthropic = page.locator('#assistant-settings [data-provider="anthropic"]');
  await anthropic.getByRole("button", { name: "Add" }).click();
  await page.getByLabel("API key").fill("sk-ant-e2e-fake-key-t00l");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("combobox", { name: "Default model" }).click();
  await page.getByRole("option", { name: "Fake Claude Large" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();

  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Have a look around. TOOLS");
  await box.press("Enter");
  await expect(page.getByText("I looked at your portfolio and pinned one line")).toBeVisible();
  await expect(page.locator("[data-kind='topic']")).toHaveText("A first look");
  await page.screenshot({ path: test.info().outputPath("topic.png") });
  const run = page.locator("[data-kind='run']").last();
  await expect(run).toContainText("Looked at your holdings · pinned a line · wrote 2 files");
  await run.getByRole("button").first().click();
  await run.getByRole("button", { name: "Details" }).first().click();
  await expect(run.getByText("Got").first()).toBeVisible();

  const made = page.locator("[data-made='reports/first-look.md']");
  await made.getByRole("button", { name: "Show reports/first-look.md" }).click();
  await expect(made.getByRole("heading", { name: "First look" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("made-card.png") });

  // The skill it wrote is the owner's to rewrite.
  await page.getByRole("tab", { name: "Made" }).click();
  const skills = page.getByRole("region", { name: "Skills" });
  await skills.getByRole("button", { name: "Edit skills/first-look.md" }).click();
  await skills.getByRole("textbox").fill("How to take a first look.\n\nRead the holdings only.");
  await page.screenshot({ path: test.info().outputPath("skill-edit.png") });
  await skills.getByRole("button", { name: "Save" }).click();
  await skills.getByRole("button", { name: "Show skills/first-look.md" }).click();
  await expect(skills.getByText("Read the holdings only.")).toBeVisible();
  await expect(skills.getByText("Read the overview.")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("skills.png") });

  await page.getByRole("link", { name: "Overview" }).click();
  const pin = page.locator("[data-slot='overview-pin']");
  await expect(pin).toContainText("Most of your money sits in one place");
  await pin.getByRole("button", { name: "Unpin" }).click();
  await expect(pin).toHaveCount(0);
});

test("it gives an address to be called at, shows that it waits, and speaks when called", async ({
  page,
  request,
}) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await gotoHydrated(page, "/settings");
  const anthropic = page.locator('#assistant-settings [data-provider="anthropic"]');
  await anthropic.getByRole("button", { name: "Add" }).click();
  await page.getByLabel("API key").fill("sk-ant-e2e-fake-key-c4ll");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("combobox", { name: "Default model" }).click();
  await page.getByRole("option", { name: "Fake Claude Large" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();

  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Let my monitor reach you. CALLME");
  await box.press("Enter");
  const told = page.getByText(/Call me at http/);
  await expect(told).toBeVisible();
  const path = /\/api\/assistant-inbox\/[0-9a-f]+/.exec((await told.textContent()) ?? "")?.[0];
  expect(path).toBeTruthy();
  const address = path ?? "";

  await page.getByRole("tab", { name: "Tasks" }).click();
  const row = page.locator("[data-watch]");
  await expect(row.getByText("Tell me what my monitor reports")).toBeVisible();
  await expect(row.getByText("Wakes when a service calls its address")).toBeVisible();

  await page.getByRole("tab", { name: "Chat" }).click();
  expect((await request.post(address, { data: "500 ETH left the wallet" })).status()).toBe(202);
  await expect(page.getByText("HEARD")).toBeVisible();

  await page.getByRole("tab", { name: "Tasks" }).click();
  await row.hover();
  await row.getByRole("button", { name: "Stop watching" }).click();
  await expect(row).toHaveCount(0);
  expect((await request.post(address, { data: "again" })).status()).toBe(404);
});
