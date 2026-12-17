// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { htmlToSnapshot } from './web-html.js';
import { WebLoader } from './web.loader.js';
import { createCanvas } from '../../storage/compatibility/canvas.js';
import { getCanvasStore } from '../../storage/index.js';
import webRoutes from '../../web/web.route.js';
import { setWorkspacePath } from '../../workspace.js';

describe('htmlToSnapshot — body text fallback', () => {
  it('leaves script, style, noscript and template source out of the text', () => {
    const html = `<!doctype html><html><head><title>Map</title><style>body{color:red}</style></head>
      <body><div id="app">Visible heading</div><span>and a label</span>
      <script>const TREE={"k":"g","kids":[{"name":"hidden data"}]}</script>
      <style>.x{margin:0}</style><noscript>enable js</noscript>
      <template><p>template body</p></template></body></html>`;
    const { content, title } = htmlToSnapshot(html);
    expect(title).toBe('Map');
    expect(content).toContain('Visible heading');
    expect(content).toContain('and a label');
    for (const hidden of [
      'TREE',
      'hidden data',
      'margin',
      'enable js',
      'template body',
      'color:red',
    ]) {
      expect(content).not.toContain(hidden);
    }
  });

  it('still returns article text when Readability finds an article', () => {
    const paragraph = 'A real sentence about something readable. '.repeat(30);
    const { content } = htmlToSnapshot(
      `<html><head><title>T</title></head><body><article><p>${paragraph}</p></article><script>var x = 1;</script></body></html>`,
    );
    expect(content).toContain('A real sentence');
    expect(content).not.toContain('var x');
  });
});

/**
 * A page shaped like the one that stalled production: a prototype whose data
 * lives in a 1 MB inline script (full of `[`, `](`, `**` and inline images),
 * with a little visible UI text.
 */
function prototypePage(): string {
  const image = `data:image/png;base64,${Buffer.alloc(300, 7).toString('base64')}`;
  const tree = JSON.stringify({
    kids: Array.from({ length: 4000 }, (_, i) => ({
      id: `n${i}`,
      name: `Node ${i}`,
      image,
      html: `<h1>Title ${i}</h1>\n<p>See <a href=\"#n${i}\">[a](b)</a> **bold** [x]</p>`,
    })),
  });
  return `<!doctype html><html><head><title>认知地图原型</title></head><body>
    <div id="hud">↑ 上一级 双击进入一个块 Esc 回上一级</div>
    <script>const TREE=${tree};</script></body></html>`;
}

describe('a prototype page with a 1 MB inline script', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'huabu-proto-'));
    setWorkspacePath(dir);
    writeFileSync(join(dir, 'proto.html'), prototypePage());
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('extracts the visible text, of reasonable length, and serves reader and preview fast', async () => {
    const result = await new WebLoader().load(join(dir, 'proto.html'));
    expect(result.title).toBe('认知地图原型');
    expect(result.content).toContain('双击进入一个块');
    expect(result.content).not.toContain('const TREE');
    expect(result.content.length).toBeLessThan(1000);

    createCanvas('c1');
    getCanvasStore('c1').writeNode('node-proto', {
      nodeId: 'node-proto',
      type: 'web',
      label: result.title ?? 'proto',
      content: result.content,
      src: 'artifact-proto.html',
    });
    const app = fastify();
    await app.register(webRoutes, { prefix: '/web' });
    try {
      const started = performance.now();
      const [reader, preview] = await Promise.all(
        ['reader', 'preview'].map((kind) =>
          app.inject({
            method: 'GET',
            url: `/web/${kind}?canvasId=c1&nodeId=node-proto`,
          }),
        ),
      );
      expect(reader.statusCode).toBe(200);
      expect(preview.statusCode).toBe(200);
      expect(preview.json().contentHtml).toBeTruthy();
      expect(performance.now() - started).toBeLessThan(2000);
    } finally {
      await app.close();
    }
  }, 30_000);
});
