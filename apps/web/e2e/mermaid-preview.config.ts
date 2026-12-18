// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { defineConfig } from '@playwright/test';

import rendererConfig from './latex-preview.config';

export default defineConfig(rendererConfig, {
  testMatch: 'mermaid-preview.spec.ts',
  outputDir: '../test-results/mermaid-preview',
});
