import { defineConfig, devices } from "@playwright/test";
import { FAKE_ANTHROPIC_URL } from "./e2e/fixtures/assistant";
import { FAKE_BINANCE_URL } from "./e2e/fixtures/sync";

// Port 3100, not 3000: keeps e2e apart from the daily dev server, which has its own database and
// would be reused locally against the real Binance.
const PORT = 3100;
// Plain http: WebAuthn treats http://localhost as a secure context, and TLS is the reverse
// proxy's job in production. BETTER_AUTH_URL below must be this origin exactly: expectedOrigin is the full origin.
const BASE_URL = `http://localhost:${PORT}`;

// The assistant holds unprompted messages during its owner's quiet hours, and the owner's zone is
// the browser's. A zone where it is around noon keeps the suite the same at every hour.
// POSIX-style names invert the sign: Etc/GMT-7 is UTC+7.
const NOON_HOURS = 12;
const noonOffset = NOON_HOURS - new Date().getUTCHours();
const MIDDAY_ZONE =
  noonOffset === 0 ? "Etc/GMT" : `Etc/GMT${noonOffset > 0 ? "-" : "+"}${Math.abs(noonOffset)}`;

// What the server under test runs with. Every value is fake, and nothing is read from `.env`, so
// real credentials never reach e2e.
const SERVER_ENV = {
  PORT: String(PORT),
  // A fresh in-process database per run; CI points this at its Postgres service instead.
  DATABASE_URL: process.env.E2E_DATABASE_URL ?? "pglite://memory",
  BETTER_AUTH_URL: BASE_URL,
  BETTER_AUTH_SECRET: "e2e-fake-auth-secret-000000000000",
  // 32-byte base64 key (decodes to "e2e-fake-secrets-key-32-bytes!!!").
  SECRETS_KEY: "ZTJlLWZha2Utc2VjcmV0cy1rZXktMzItYnl0ZXMhISE=",
  LOG_LEVEL: "warning",
  // All Binance hosts and CoinGecko go to the local fake server (e2e/fixtures/binance-server.mjs);
  // otherwise the price job hits the real network and blocks the one-at-a-time job worker.
  BINANCE_API_BASE: FAKE_BINANCE_URL,
  BINANCE_FAPI_BASE: FAKE_BINANCE_URL,
  BINANCE_DAPI_BASE: FAKE_BINANCE_URL,
  COINGECKO_API_BASE: `${FAKE_BINANCE_URL}/coingecko/api/v3`,
  // Any pro key selects the pro tier's rate gate (keyless spaces calls ~6s apart, and the serial job
  // worker queues sync behind them); the pro host honours the same base override, so calls still
  // reach the fake server, which ignores the header.
  COINGECKO_PRO_API_KEY: "e2e-fake-coingecko-pro-key",
  // The assistant's model provider: the fake Messages API (e2e/fixtures/anthropic-server.mjs).
  ANTHROPIC_BASE_URL: FAKE_ANTHROPIC_URL,
  // The origin of the address the assistant hands out for outside services to call; it must be
  // https, so a spec calls the same path on the local server instead.
  PUBLIC_URL: "https://folio.e2e.test",
};

// E2E covers what unit tests can't: WebAuthn ceremonies are judged by the browser and
// authenticator, so they run against a CDP virtual authenticator. Chromium only (CDP WebAuthn domain).
export default defineConfig({
  testDir: "./e2e",
  // Serial: one server and one job worker; parallel specs would wait on each other's sync jobs.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // Retries stay, but CI reads the JSON report and fails the job when `stats.flaky > 0`, so a
  // pass-on-retry can't hide an unstable test.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["github"], ["json", { outputFile: "playwright-report/results.json" }]]
    : "list",
  // Default 5s is too short for a sync round that goes through the job worker.
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    // The suite is about the app, not the PWA shell: a worker taking control reloads the page under a test.
    serviceWorkers: "block",
    timezoneId: MIDDAY_ZONE,
    trace: "retain-on-failure",
    // Fail fast when a ceremony hangs instead of waiting the default 30s.
    actionTimeout: 15_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // Fake Binance: an offline, always-succeeding, controllable upstream for the sync flow.
      command: "node e2e/fixtures/binance-server.mjs",
      url: `${FAKE_BINANCE_URL}/ping`,
      reuseExistingServer: !process.env.CI,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // Fake Anthropic: model listing and a `finish`-only Messages API, so the assistant answers offline.
      command: "node e2e/fixtures/anthropic-server.mjs",
      url: `${FAKE_ANTHROPIC_URL}/ping`,
      reuseExistingServer: !process.env.CI,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // The production build of the real server, the same `server.mjs` the container runs. CI
      // builds in its own step; locally the build is part of starting.
      command: process.env.CI ? "node server.mjs" : "pnpm build && node server.mjs",
      env: SERVER_ENV,
      // Up only once migrations have run and the database answers.
      url: `${BASE_URL}/api/health`,
      // Reuse a running server locally; port 3100 only ever hosts the e2e server.
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
