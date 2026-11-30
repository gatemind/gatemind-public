// Playwright settings for the dashboard end-to-end and accessibility run (Story 1.13, AC1 to AC3).
// Started only through `npm run test:e2e` (tools/e2e/run.mjs), which builds a fresh instance and
// sets E2E_BASE_URL and E2E_SETUP_TOKEN. One worker, in file order: the steps share one instance.
import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.E2E_BASE_URL;
if (!baseURL) {
  throw new Error('E2E_BASE_URL is not set. Run the tests with: npm run test:e2e');
}

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.mjs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../dist/e2e-results',
  use: {
    baseURL,
    // A fresh browser context per test file; nothing is stored between runs.
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
