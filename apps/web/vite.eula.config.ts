// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: '../desktop/dist/eula',
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL('./eula.html', import.meta.url)),
    },
  },
});
