// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: { host: '127.0.0.1', port: 5397, strictPort: true },
  preview: { host: '127.0.0.1', port: 5397, strictPort: true },
  build: {
    outDir: 'dist/chatview',
    target: 'es2022',
    rollupOptions: {
      input: fileURLToPath(new URL('./chatview.html', import.meta.url)),
    },
  },
});
