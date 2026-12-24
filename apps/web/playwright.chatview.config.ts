// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'chatview.spec.ts',
  timeout: 240_000,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1000, height: 800 },
    deviceScaleFactor: 1,
    baseURL: 'http://127.0.0.1:5397',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'pnpm exec vite preview --config vite.chatview.config.ts',
    url: 'http://127.0.0.1:5397/chatview.html',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
