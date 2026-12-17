// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WebLoader } from './web.loader.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'huabu-web-loader-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('WebLoader — page parsing off the event loop', () => {
  it('extracts a local page and leaves the event loop free while a heavy one is parsed', async () => {
    // Deeply nested markup with thousands of nodes takes seconds to parse.
    const nodes = Array.from(
      { length: 4000 },
      (_, i) =>
        `<div class="n"><span>Node ${i}</span><p>Description text number ${i}, with <a href="#x">a link</a>.</p></div>`,
    ).join('');
    const html = `<!doctype html><html><head><title>Map</title></head><body>${'<div>'.repeat(200)}${nodes}${'</div>'.repeat(200)}</body></html>`;
    const file = join(dir, 'map.html');
    writeFileSync(file, html);

    let maxStall = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      maxStall = Math.max(maxStall, now - last);
      last = now;
    }, 10);

    try {
      const result = await new WebLoader().load(file);
      expect(result.title).toBe('Map');
      expect(result.content).toContain('Node 3999');
    } finally {
      clearInterval(ticker);
    }
    expect(maxStall).toBeLessThan(250);
  }, 30_000);

  it('extracts a burst of pages beyond the worker queue without failing any', async () => {
    const files = Array.from({ length: 40 }, (_, i) => {
      const file = join(dir, `page-${i}.html`);
      writeFileSync(
        file,
        `<!doctype html><html><head><title>Page ${i}</title></head><body><article><p>${`Text of page ${i}. `.repeat(40)}</p></article></body></html>`,
      );
      return file;
    });
    const results = await Promise.all(
      files.map((file) => new WebLoader().load(file)),
    );
    expect(results.map((r) => r.title)).toEqual(
      files.map((_, i) => `Page ${i}`),
    );
  }, 60_000);
});
