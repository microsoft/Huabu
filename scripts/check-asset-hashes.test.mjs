// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('./check-asset-hashes.mjs', import.meta.url),
);

function dist(t, names) {
  const directory = mkdtempSync(join(tmpdir(), 'huabu-asset-hashes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'assets', 'nested'), { recursive: true });
  for (const name of names) writeFileSync(join(directory, 'assets', name), 'x');
  return directory;
}
const run = (directory) =>
  spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });

test('accepts Vite-hashed names, including dotted and underscored ones', (t) => {
  const result = run(
    dist(t, [
      'index-C1vu3hbE.js',
      'vendor-xyflow-C5ap-Sga.css',
      'KaTeX_AMS-Regular-BQhdFMY1.woff2',
      'nested/App-hlxXG5WX.js',
      'loading.worker-_a1B2c3D.js',
    ]),
  );
  assert.equal(result.status, 0, result.stderr);
});

test('fails and names every file without a hash', (t) => {
  const result = run(
    dist(t, ['index-C1vu3hbE.js', 'logo.svg', 'nested/data.json', 'a-b.js']),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /logo\.svg/);
  assert.match(result.stderr, /nested\/data\.json/);
  assert.match(result.stderr, /a-b\.js/);
  assert.doesNotMatch(result.stderr, /index-C1vu3hbE/);
});
