import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export default defineConfig({
  testDir: '.', testMatch: 'audit.spec.mjs', fullyParallel: true, workers: 2,
  timeout: 25_000, outputDir: root + 'test-results/reader-audit',
  use: { baseURL: 'http://127.0.0.1:4179', locale: 'zh-CN' },
  projects: [
    { name: 'firefox-touch', use: { browserName: 'firefox', viewport: { width: 390, height: 760 }, hasTouch: true } },
    { name: 'chromium-touch', use: { ...devices['Pixel 7'] } },
  ],
  webServer: { command: 'node fixtures/server.mjs', cwd: root, url: 'http://127.0.0.1:4179', reuseExistingServer: false },
});
