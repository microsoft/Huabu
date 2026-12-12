// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { join, sep } from 'node:path';

import staticPlugin from '@fastify/static';

import type { FastifyInstance } from 'fastify';

/** A year, and `immutable` so a reload does not revalidate either. */
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * Serve the pre-built web application from `root`. Every path that names no
 * file falls back to `index.html`, so client-side routes load the app, except
 * under `/api`: an API path no route serves is a 404 there, not a page.
 * The fallback uses `reply.sendFile`, which the host's own `@fastify/static`
 * registration provides.
 *
 * Everything under `/assets/` is emitted by Vite with a content hash in its
 * name, so a given URL never changes and is cached for a year. Without this,
 * `@fastify/static` answers `max-age=0` and every start revalidates each file
 * (one round trip apiece, which dominates a remote Server's load time).
 * `index.html` and the other unhashed files keep revalidating, so a new
 * deployment is picked up at the next load.
 */
export function registerWebShell(app: FastifyInstance, root: string): void {
  const hashedAssets = join(root, 'assets') + sep;
  app.register(async (shell) => {
    // The application shell is what a browser loads to sign in.
    shell.addHook('onRoute', (route) => {
      route.config = { ...route.config, identity: 'shell' };
    });
    await shell.register(staticPlugin, {
      root,
      prefix: '/',
      decorateReply: false,
      setHeaders: (res, filePath) => {
        if (filePath.startsWith(hashedAssets))
          res.header('Cache-Control', IMMUTABLE_CACHE_CONTROL);
      },
    });
  });
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?', 1)[0];
    if (path === '/api' || path.startsWith('/api/'))
      return reply.code(404).send({
        message: `Route ${request.method}:${path} not found`,
      });
    return reply.sendFile('index.html', root);
  });
}
