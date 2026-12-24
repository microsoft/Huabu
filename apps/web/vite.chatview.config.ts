// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  root:
    mode === 'panel'
      ? fileURLToPath(new URL('./chatview-panel', import.meta.url))
      : undefined,
  define: { __APP_VERSION__: JSON.stringify('chatview-lab') },
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: { host: '127.0.0.1', port: 5397, strictPort: true },
  preview: { host: '127.0.0.1', port: 5397, strictPort: true },
  build: {
    emptyOutDir: true,
    outDir:
      mode === 'panel'
        ? '../dist/chatview-panel'
        : mode === 'reference'
          ? 'dist/chatview-reference'
          : 'dist/chatview',
    target: 'es2022',
    rollupOptions: {
      input: fileURLToPath(
        new URL(
          mode === 'panel'
            ? './chatview-panel/index.html'
            : mode === 'reference'
              ? './chatview-reference.html'
              : './chatview.html',
          import.meta.url,
        ),
      ),
    },
  },
}));
