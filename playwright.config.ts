import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './test/e2e',
  outputDir: './tmp/playwright-results',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 4 : 1,
  reporter: process.env.CI
    ? [['github'], ['html', { outputFolder: 'tmp/playwright-report', open: 'never' }], ['json', { outputFile: 'tmp/playwright-results.json' }]]
    : [['list']],

  use: {
    baseURL: 'http://127.0.0.1:3001',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: {
    command: 'bin/rails server -p 3001 -e test',
    port: 3001,
    timeout: 30_000,
    reuseExistingServer: !process.env.CI,
    env: {
      RAILS_ENV: 'test',
      PORT: '3001',
      DEV_TOOLBAR: '1',
    },
  },
});
