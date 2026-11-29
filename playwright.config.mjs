// Browser tests (Playwright 1.63.0, pinned to the preinstalled Chromium build).
// Run: npm run test:browser   — see docs/testing.md.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '__tests__/browser',
  testMatch: '**/*.spec.mjs',
  globalSetup: './__tests__/browser/global-setup.mjs',
  fullyParallel: true,
  workers: 3,
  timeout: 30_000,
  forbidOnly: true,
  reporter: [['list']],
  use: { baseURL: 'http://cernly.test', trace: 'retain-on-failure', viewport: { width: 1400, height: 900 } },
  outputDir: '__tests__/browser/.dist/results',
});
