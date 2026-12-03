import { expect, test } from "@playwright/test";
import { dismissPasskeyPrompt, signUpAndLogin } from "./fixtures/app";
import { accountIdByLabel, addBinanceAccount, waitForSnapshot } from "./fixtures/sync";

// Horizontal overflow emerges from layout, so only a real browser can measure it.
// Measured with data present: long symbols and big numbers in holding rows are what push the width.
test.describe("narrow phone: home does not overflow horizontally", () => {
  test.describe.configure({ timeout: 120_000 });
  // iPhone 12/13/14 logical width in CSS px.
  test.use({ viewport: { width: 390, height: 844 } });

  test("after syncing data, home fits a 390px viewport", async ({ page }) => {
    await signUpAndLogin(page);
    await dismissPasskeyPrompt(page);
    await page.goto("/accounts");
    // Let the background sync run: the snapshot is what puts holding rows on the page.
    await addBinanceAccount(page, "E2E Mobile");
    const id = await accountIdByLabel(page, "E2E Mobile");
    await waitForSnapshot(
      page,
      id,
      (s) => s.balances.length > 0,
      "sync wrote no snapshot; cannot measure the populated layout",
    );

    await page.goto("/");
    // Measure the final layout, not the pending skeleton.
    await expect(page.getByText("Syncing…")).toHaveCount(0, { timeout: 30_000 });

    const { scrollWidth, clientWidth } = await page.evaluate(() => {
      const el = document.documentElement;
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    expect(scrollWidth, `home overflows by ${scrollWidth - clientWidth}px`).toBeLessThanOrEqual(
      clientWidth,
    );
  });

  // A user-supplied string (portfolio, account, tag, pinned tab, token) must truncate, not widen the
  // page: the closed portfolio menu once laid every page out 651px wide and pushed the dock off screen.
  test("80-character names everywhere: every page fits and the dock stays on screen", async ({
    page,
  }) => {
    await signUpAndLogin(page);
    await dismissPasskeyPrompt(page);
    const long = (word: string) => `${word}-`.repeat(20).slice(0, 80);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const now = Date.now();
    const records: Record<string, unknown>[] = [
      { type: "meta", version: 5, app: "folio", exportedAt: now },
      { type: "token", id: id(1), symbol: "BTC", name: "Bitcoin", refs: [] },
      { type: "token", id: id(2), symbol: long("SYMBOL"), name: long("TokenName"), refs: [] },
      {
        type: "portfolio",
        id: id(10),
        name: "Main",
        isDefault: true,
        sortOrder: 0,
        createdAt: now,
      },
      {
        type: "portfolio",
        id: id(11),
        name: long("PortfolioName"),
        isDefault: false,
        sortOrder: 1,
        createdAt: now,
      },
      { type: "account", id: id(20), connectorId: "binance", label: long("AccountName") },
      { type: "portfolioMember", accountId: id(20), portfolioId: id(11) },
      {
        type: "tag",
        id: id(30),
        portfolioId: id(10),
        name: long("TagName"),
        sortOrder: 0,
        createdAt: now,
      },
      { type: "accountTag", accountId: id(20), tagId: id(30) },
      { type: "tabPin", kind: "tag", tagId: id(30), sortOrder: 0 },
      { type: "tabPin", kind: "account", accountId: id(20), sortOrder: 1 },
      {
        type: "snapshot",
        accountId: id(20),
        takenAt: now - 60_000,
        totalUsd: 12_345_678_901,
        balances: [
          {
            tokenId: id(1),
            amount: 1.5,
            usdValue: 90_000,
            kind: "spot",
            selfPrice: 60_000,
            platform: "binance",
          },
          {
            tokenId: id(2),
            amount: 123_456_789_012_345,
            usdValue: 12_345_588_901,
            kind: "spot",
            platform: "binance",
          },
        ],
      },
    ];
    const counts: Record<string, number> = {};
    for (const r of records.slice(1)) counts[String(r.type)] = (counts[String(r.type)] ?? 0) + 1;
    records.push({ type: "end", counts });
    const imported = await page.request.post("/api/import", {
      headers: { "content-type": "application/x-ndjson" },
      data: `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    });
    expect(imported.ok(), await imported.text()).toBe(true);

    // Import keeps its own ids; read back the ones it gave the two portfolios.
    const exported = await page.request.get("/api/export");
    const portfolios = (await exported.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; id: string })
      .filter((r) => r.type === "portfolio")
      .map((r) => r.id);
    expect(portfolios).toHaveLength(2);

    for (const portfolio of portfolios) {
      for (const path of ["/", "/accounts", "/insights", "/assistant", "/settings"]) {
        await page.goto(`${path}?portfolio=${portfolio}`);
        const dock = page.getByRole("link", { name: "Accounts" });
        await expect(dock).toBeVisible();
        // Let the page's data render: the overflowing names arrive with it.
        await page.waitForLoadState("networkidle");
        const { scrollWidth, innerWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(scrollWidth, `${path} in ${portfolio} overflows`).toBe(innerWidth);
        const box = await dock.boundingBox();
        expect(box && box.y + box.height <= 844, `${path}: the dock is below the screen`).toBe(
          true,
        );
      }
    }
  });
});
