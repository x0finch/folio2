import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  addManualAccount,
  dismissPasskeyPrompt,
  gotoHydrated,
  signUpAndLogin,
} from "./fixtures/app";
import { addBinanceAccount } from "./fixtures/sync";

// Asks a real model a list of questions through the chat and saves what it answered, for a person
// to read: how the assistant talks is not something a fake model can show. Opt-in and never in CI:
// it needs a key, spends money and asserts nothing about the answers.
//
//   REAL_MODEL_KEY=... pnpm exec playwright test e2e/real-model.spec.ts --trace off
//
// REAL_MODEL_PROVIDER (default `openrouter`) and REAL_MODEL_NAME (the model's name as the picker
// lists it) choose the model; REAL_MODEL_QUESTIONS points at another list. Behind an HTTPS proxy
// the server needs NODE_USE_ENV_PROXY=1.

const KEY = process.env.REAL_MODEL_KEY;
const PROVIDER = process.env.REAL_MODEL_PROVIDER ?? "openrouter";
const MODEL_NAME = process.env.REAL_MODEL_NAME ?? "DeepSeek V4.1 Flash";
const QUESTIONS_FILE =
  process.env.REAL_MODEL_QUESTIONS ??
  new URL("./fixtures/real-model-questions.json", import.meta.url).pathname;

const FIRST_HELLO_TIMEOUT_MS = 180_000;
const ANSWER_TIMEOUT_MS = 240_000;
/** A streamed answer is listed a moment before its last bubble settles. */
const SETTLE_MS = 2_500;
const RUN_TIMEOUT_MS = 40 * 60_000;

interface Question {
  readonly q: string;
}

test.skip(KEY === undefined, "set REAL_MODEL_KEY to ask a real model");
test.setTimeout(RUN_TIMEOUT_MS);

test("a real model answers the question list", async ({ page }, testInfo) => {
  const questions: ReadonlyArray<Question> = JSON.parse(readFileSync(QUESTIONS_FILE, "utf8"));

  await signUpAndLogin(page);
  await dismissPasskeyPrompt(page);
  await page.goto("/accounts");
  await addBinanceAccount(page, "Main Binance");
  // The first modal is still leaving: a second opened over its exit animation loses its click.
  await expect(page.getByRole("button", { name: "Close modal" })).toHaveCount(0);
  await addManualAccount(page, "Cold wallet");

  await gotoHydrated(page, "/settings");
  const provider = page.locator(`#assistant-settings [data-provider="${PROVIDER}"]`);
  await provider.getByRole("button", { name: "Add" }).click();
  await page.getByLabel("API key").fill(KEY ?? "");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("combobox", { name: "Default model" }).click();
  await page.keyboard.type(MODEL_NAME);
  await page.getByRole("option", { name: MODEL_NAME }).first().click();
  await page.getByRole("link", { name: "Open", exact: true }).click();

  const box = page.getByRole("textbox", { name: "Message" });
  const answers = page.locator('[data-kind="message"]');
  const runs = page.locator('[data-kind="run"]');
  await expect(answers).toHaveCount(1, { timeout: FIRST_HELLO_TIMEOUT_MS });

  const asked: Array<{ q: string; a: string; seconds?: number; steps?: string }> = [
    { q: "(first hello)", a: await answers.last().innerText() },
  ];
  const out = testInfo.outputPath("answers.json");
  for (const { q } of questions) {
    const before = await answers.count();
    const started = Date.now();
    await box.fill(q);
    await box.press("Enter");
    await expect
      .poll(() => answers.count(), { timeout: ANSWER_TIMEOUT_MS })
      .toBeGreaterThan(before);
    await page.waitForTimeout(SETTLE_MS);
    asked.push({
      q,
      a: await answers.last().innerText(),
      seconds: Math.round((Date.now() - started) / 1000),
      steps: (await runs.last().innerText()).split("\n")[0],
    });
    writeFileSync(out, JSON.stringify(asked, null, 2));
  }
  await testInfo.attach("answers", { path: out, contentType: "application/json" });
});
