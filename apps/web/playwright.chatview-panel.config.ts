// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'chatview-panel.lab.ts',
  outputDir: 'test-results/panel',
  timeout: 60000,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5397',
    viewport: { width: 1000, height: 800 },
    deviceScaleFactor: 1,
  },
  webServer: [
    {
      command:
        'pnpm exec vite preview --config vite.chatview.config.ts --mode panel',
      url: 'http://127.0.0.1:5397/',
    },
    {
      command:
        'pnpm exec vite preview --config vite.chatview.config.ts --mode reference --port 5398',
      url: 'http://127.0.0.1:5398/chatview-reference.html',
    },
  ],
});
