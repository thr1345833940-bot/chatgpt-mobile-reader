import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: ['**/*.spec.ts', '**/*.spec.mjs'],
  fullyParallel: true,
  workers: 4,
  timeout: 25_000,
  use: { locale: 'zh-CN', baseURL: 'http://127.0.0.1:4179', trace: 'retain-on-failure' },
  projects: [
    { name: 'firefox-touch', use: { browserName: 'firefox', viewport: { width: 390, height: 760 }, hasTouch: true } },
    { name: 'chromium-touch', use: { ...devices['Pixel 7'] } },
  ],
  webServer: { command: 'node fixtures/server.mjs', url: 'http://127.0.0.1:4179', reuseExistingServer: false },
});
