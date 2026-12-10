// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WEB_PAGE_PROBE_SCRIPT } from '@huabu/shared';

import interactiveViewRoutes from './interactive-view.route.js';
import { interactiveViewService } from './interactive-view.service.js';

const RENDERER = '<!doctype html><html><body><p>View</p></body></html>';

// The renderer's bytes come from the Space's artifacts; the probe path reads
// them whole.
vi.mock('../storage/index.js', () => ({
  space: () => ({
    artifacts: {
      read: async (name: string) =>
        name === 'renderer.html' ? Buffer.from(RENDERER) : null,
    },
  }),
}));

async function buildApp() {
  const app = fastify();
  await app.register(interactiveViewRoutes, { prefix: '/interactive-views' });
  await app.ready();
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Interactive View renderer route', () => {
  it('adds the page probe when a frame asks for it, under the renderer policy', async () => {
    vi.spyOn(interactiveViewService, 'get').mockResolvedValue({
      rendererArtifact: 'renderer.html',
    } as Awaited<ReturnType<typeof interactiveViewService.get>>);
    const app = await buildApp();
    try {
      const framed = await app.inject({
        method: 'GET',
        url: '/interactive-views/c1/n1/renderer?probe=1',
      });
      expect(framed.statusCode).toBe(200);
      expect(framed.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(framed.body).toBe(
        `${RENDERER}<script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script>`,
      );
      // The renderer's own policy still holds, and the sandbox with it.
      const policy = [framed.headers['content-security-policy']]
        .flat()
        .join(' | ');
      expect(policy).toContain("connect-src 'none'");
      expect(policy).toContain("script-src 'unsafe-inline'");
      expect(policy).toContain('sandbox');
    } finally {
      await app.close();
    }
  });

  it('reports a missing renderer and refuses an unknown probe value', async () => {
    vi.spyOn(interactiveViewService, 'get').mockResolvedValue({
      rendererArtifact: 'gone.html',
    } as Awaited<ReturnType<typeof interactiveViewService.get>>);
    const app = await buildApp();
    try {
      const missing = await app.inject({
        method: 'GET',
        url: '/interactive-views/c1/n1/renderer?probe=1',
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'renderer_not_found' });
      const invalid = await app.inject({
        method: 'GET',
        url: '/interactive-views/c1/n1/renderer?probe=yes',
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
