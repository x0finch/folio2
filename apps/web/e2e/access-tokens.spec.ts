import { dismissPasskeyPrompt, signUpAndLogin } from "./fixtures/app";
import { expect, test } from "./fixtures/test";

// Another AI app reading the portfolio: the owner makes a token in Settings, the app calls Folio's
// MCP address with it, and a revoked token stops working at once.
test("a token made in Settings reads the portfolio over MCP until it is revoked", async ({
  page,
}) => {
  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await page.goto("/settings");

  // The card fades in, and text is read only once it shows.
  const shown = page.locator('[data-slot="mcp-address"]');
  await expect(shown).toHaveText(/\/api\/mcp$/);
  const address = (await shown.textContent()) ?? "";

  await page.getByRole("button", { name: "New token" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("Claude desktop");
  await page.getByRole("button", { name: "Create" }).click();
  const made = page.locator('[data-slot="new-token"]');
  await expect(made).toHaveText(/^folio_/);
  const token = (await made.textContent()) ?? "";
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/made.png` });
  await page.getByRole("button", { name: "Done" }).click();

  const row = page.locator('[data-access-token="Claude desktop"]');
  await expect(row).toContainText(`token …${token.slice(-4)}`);
  await expect(row).toContainText("never used");
  await expect(page.getByText(token)).toHaveCount(0);

  const ask = (method: string, params?: unknown) =>
    page.request.post(address, {
      headers: { authorization: `Bearer ${token}` },
      data: { jsonrpc: "2.0", id: 1, method, params },
    });
  const listed = await (await ask("tools/list")).json();
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain("get_overview");
  const overview = await (await ask("tools/call", { name: "get_overview" })).json();
  expect(JSON.parse(overview.result.content[0].text)).toHaveProperty("net_worth_usd");

  await page.reload();
  await expect(row).not.toContainText("never used");
  if (process.env.SHOTS)
    await page
      .locator("section", { has: row })
      .screenshot({ path: `${process.env.SHOTS}/card.png` });

  await page.getByRole("button", { name: "Revoke Claude desktop" }).click();
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(row).toHaveCount(0);
  expect((await ask("tools/list")).status()).toBe(401);
});
