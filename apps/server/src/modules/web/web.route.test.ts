// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import webRoutes from './web.route.js';
import { createCanvas } from '../storage/compatibility/canvas.js';
import { getCanvasStore } from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

let tmp: string;

async function buildApp() {
  const app = fastify();
  await app.register(webRoutes, { prefix: '/web' });
  await app.ready();
  return app;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-web-route-'));
  setWorkspacePath(tmp);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('GET /api/web/page', () => {
  it('marks direct .mhtml artifact keys as static snapshots', async () => {
    const canvasId = 'c1';
    const nodeId = 'n1';
    createCanvas(canvasId);
    getCanvasStore(canvasId).writeNode(nodeId, {
      nodeId,
      type: 'web',
      label: 'Archived page',
      content: '',
      src: 'art_abc.mhtml',
    });

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/web/page?canvasId=${canvasId}&nodeId=${nodeId}`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        src: '/api/canvas/c1/artifact/art_abc.mhtml',
        kind: 'html',
        embeddable: true,
        snapshot: true,
      });
    } finally {
      await app.close();
    }
  });

  it('frames a stored HTML page with the page probe', async () => {
    const canvasId = 'c1';
    const nodeId = 'n-page';
    createCanvas(canvasId);
    getCanvasStore(canvasId).writeNode(nodeId, {
      nodeId,
      type: 'web',
      label: 'A page made here',
      content: '',
      src: 'art_abc.html',
    });

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/web/page?canvasId=${canvasId}&nodeId=${nodeId}`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        src: '/api/canvas/c1/artifact/art_abc.html?probe=1',
        kind: 'html',
        embeddable: true,
      });
    } finally {
      await app.close();
    }
  });

  it('routes Interactive Views through the restricted renderer endpoint', async () => {
    const canvasId = 'c-view';
    const nodeId = 'node-view';
    createCanvas(canvasId);
    const store = getCanvasStore(canvasId);
    const current = store.read();
    if (!current) throw new Error('Canvas was not created');
    store.write({
      ...current,
      state: {
        nodes: [
          {
            id: nodeId,
            type: 'web',
            position: { x: 0, y: 0 },
            data: {
              interactiveView: {
                protocolVersion: 1,
                ownerThreadId: 'thread-owner',
                state: {
                  schema: {
                    type: 'object',
                    properties: {},
                    additionalProperties: false,
                  },
                  value: {},
                },
                bindings: [],
                actions: [],
              },
            },
          },
        ],
        edges: [],
      },
    });
    store.writeNode(nodeId, {
      nodeId,
      type: 'web',
      label: 'Interactive View',
      content: '',
      src: 'view.html',
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/web/page?canvasId=${canvasId}&nodeId=${nodeId}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        src: '/api/interactive-views/c-view/node-view/renderer?probe=1',
        kind: 'html',
        embeddable: true,
      });
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/web/reader and /api/web/preview', () => {
  const PATHOLOGICAL = '[a]('.repeat(6000);

  function writeWebNode(nodeId: string, content: string) {
    createCanvas('c-render');
    getCanvasStore('c-render').writeNode(nodeId, {
      nodeId,
      type: 'web',
      label: 'Page',
      content,
      src: 'https://example.com/page',
    });
  }

  it('renders a normal page', async () => {
    writeWebNode('n-ok', '# Hello\n\nbody');
    const app = await buildApp();
    try {
      const reader = await app.inject({
        method: 'GET',
        url: '/web/reader?canvasId=c-render&nodeId=n-ok',
      });
      expect(reader.statusCode).toBe(200);
      expect(reader.json().html).toContain('<h1>Hello</h1>');

      const preview = await app.inject({
        method: 'GET',
        url: '/web/preview?canvasId=c-render&nodeId=n-ok',
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json().contentHtml).toContain('<h1>Hello</h1>');
    } finally {
      await app.close();
    }
  });

  it('keeps other routes responsive while a pathological page is rendered, then fails fast', async () => {
    writeWebNode('n-bad', PATHOLOGICAL);
    const app = await buildApp();
    try {
      const pending = app.inject({
        method: 'GET',
        url: '/web/reader?canvasId=c-render&nodeId=n-bad',
      });

      const started = performance.now();
      const page = await app.inject({
        method: 'GET',
        url: '/web/page?canvasId=c-render&nodeId=n-bad',
      });
      expect(page.statusCode).toBe(200);
      expect(performance.now() - started).toBeLessThan(500);

      const reader = await pending;
      expect(reader.statusCode).toBe(422);

      // The preview card survives without its body text, and asking again
      // does not parse the page again.
      const again = performance.now();
      const preview = await app.inject({
        method: 'GET',
        url: '/web/preview?canvasId=c-render&nodeId=n-bad',
      });
      const repeat = await app.inject({
        method: 'GET',
        url: '/web/reader?canvasId=c-render&nodeId=n-bad',
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json().label).toBe('Page');
      expect(preview.json().contentHtml).toBeUndefined();
      expect(repeat.statusCode).toBe(422);
      expect(performance.now() - again).toBeLessThan(500);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe('GET /api/web/reader and /api/web/preview — a page with many inline images', () => {
  it('answers at once for the ~2 MB Markdown such a page produces', async () => {
    const image = `![n](data:image/png;base64,${Buffer.alloc(46_000, 7).toString('base64')})`;
    const content = Array.from({ length: 37 }, () => image).join('\n\n');
    expect(content.length).toBeGreaterThan(2_000_000);
    createCanvas('c-inline');
    getCanvasStore('c-inline').writeNode('n-inline', {
      nodeId: 'n-inline',
      type: 'web',
      label: 'Map',
      content,
      src: 'art_map.html',
    });

    const app = await buildApp();
    try {
      const started = performance.now();
      const reader = await app.inject({
        method: 'GET',
        url: '/web/reader?canvasId=c-inline&nodeId=n-inline',
      });
      const preview = await app.inject({
        method: 'GET',
        url: '/web/preview?canvasId=c-inline&nodeId=n-inline',
      });
      expect(reader.statusCode).toBe(422);
      expect(preview.statusCode).toBe(200);
      expect(preview.json().contentHtml).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      await app.close();
    }
  });
});
