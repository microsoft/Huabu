#!/usr/bin/env node
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Usage: node scripts/check-asset-hashes.mjs [<web-dist-dir>]
//
// The Server caches everything under `/assets/` for a year (`immutable`, see
// apps/server/src/modules/web-shell.ts), which is only safe while every file
// there is named after its content, as Vite does (`name-<hash>.ext`). A file
// without a hash would never be fetched again after its first download. Runs
// after the web build, so it costs nothing at run time.

import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Vite's default `[name]-[hash].[ext]`: an 8-character base64url hash. */
const HASHED = /-[A-Za-z0-9_-]{8}\.[^./]+$/;

/** @returns {string[]} files under `<dist>/assets` (relative to it) whose name carries no hash */
export function unhashedAssets(dist) {
  const root = join(dist, 'assets');
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!HASHED.test(entry.name))
        found.push(relative(root, path).split(sep).join('/'));
    }
  };
  walk(root);
  return found.sort();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dist = resolve(process.argv[2] ?? 'apps/web/dist');
  const unhashed = unhashedAssets(dist);
  if (unhashed.length > 0) {
    console.error(
      `Files in ${join(dist, 'assets')} without a content hash in their name ` +
        `(they are cached for a year, so a change would never reach clients):\n` +
        unhashed.map((name) => `  ${name}`).join('\n') +
        `\nGive them a hash, or move them out of /assets/.`,
    );
    process.exit(1);
  }
}
