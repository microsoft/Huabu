// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * End-to-end tests for the artifact route (`/api/canvas/:canvasId/artifact/*`).
 *
 * Exercised via Fastify `inject()` against a real temp workspace and the
 * disk blob backend, so upload → serve → clone is covered through the
 * actual route wiring rather than the helper alone. This is the path that
 * previously went through `@fastify/static`'s `sendFile`, so the byte
 * range and conditional-request behaviour it used to provide is asserted
 * here too.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import multipart from '@fastify/multipart';
import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import artifactRoute from './artifact.route.js';
import { createCanvas, deleteCanvas } from '../storage/compatibility/canvas.js';
import {
  space,
  getStorage,
  resetStorageCache,
  setStorageForTesting,
} from '../storage/index.js';
import { wrapAsMhtml } from '../web/mhtml.js';
import { setWorkspacePath } from '../workspace.js';

import type { BlobScope, BlobStore } from '../storage/index.js';

let tmp: string;

async function buildApp() {
  const app = fastify();
  await app.register(multipart);
  await app.register(artifactRoute, { prefix: '/canvas' });
  await app.ready();
  return app;
}

/** Minimal multipart body — enough for `request.file()` to parse. */
function multipartBody(
  filename: string,
  contentType: string,
  body: Buffer,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = '----huabutestboundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, body, tail]),
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function installDeleteBlock(canvasId: string): {
  deleteStarted: Promise<void>;
  releaseDelete: () => void;
  putCalls: () => number;
  restore: () => void;
} {
  const current = getStorage();
  const started = deferred();
  const release = deferred();
  let putCalls = 0;
  const blobs: BlobStore = {
    kind: current.blobs.kind,
    init: () => current.blobs.init(),
    health: () => current.blobs.health(),
    close: () => current.blobs.close(),
    space(id) {
      const observe = (delegate: BlobScope): BlobScope => ({
        put(name, body) {
          putCalls += 1;
          return delegate.put(name, body);
        },
        head: (name) => delegate.head(name),
        open: (name, range) => delegate.open(name, range),
        read: (name) => delegate.read(name),
        hasMany: (names) => delegate.hasMany(names),
        list: () => delegate.list(),
        materialize: (name) => delegate.materialize(name),
        delete: (name) => delegate.delete(name),
        deleteIfUnchanged: (name, updatedAt) =>
          delegate.deleteIfUnchanged(name, updatedAt),
        async deleteAll() {
          if (id === canvasId) {
            started.resolve();
            await release.promise;
          }
          await delegate.deleteAll();
        },
      });
      const areas = current.blobs.space(id);
      return {
        artifacts: observe(areas.artifacts),
        guide: observe(areas.guide),
        memory: observe(areas.memory),
        uploads: observe(areas.uploads),
        held: observe(areas.held),
      };
    },
  };
  const restore = setStorageForTesting({ ...current, blobs });
  return {
    deleteStarted: started.promise,
    releaseDelete: release.resolve,
    putCalls: () => putCalls,
    restore,
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-artifact-'));
  setWorkspacePath(tmp);
  resetStorageCache();
  for (const canvasId of ['c1', 'src-canvas', 'dst-canvas']) {
    createCanvas(canvasId);
  }
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('artifact route', () => {
  const png = Buffer.from('0123456789');

  it('uploads and serves an artifact round-trip', async () => {
    const app = await buildApp();
    const { payload, headers } = multipartBody('shot.png', 'image/png', png);

    const upload = await app.inject({
      method: 'POST',
      url: '/canvas/c1/artifact/image',
      payload,
      headers,
    });

    expect(upload.statusCode).toBe(200);
    const { uri, mimetype } = upload.json() as {
      uri: string;
      mimetype: string;
    };
    expect(uri).toMatch(/\.png$/);
    // Preserve the main-branch upload response: the declared MIME is echoed
    // to the caller even though Disk never persisted it as blob metadata.
    expect(mimetype).toBe('image/png');

    const served = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/${uri}`,
    });
    expect(served.statusCode).toBe(200);
    expect(served.rawPayload).toEqual(png);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.headers['accept-ranges']).toBe('bytes');

    await app.close();
  });

  it('keeps the uploaded extension over the type default', async () => {
    const app = await buildApp();
    const { payload, headers } = multipartBody('clip.webm', 'video/webm', png);

    const upload = await app.inject({
      method: 'POST',
      url: '/canvas/c1/artifact/video',
      payload,
      headers,
    });

    expect((upload.json() as { uri: string }).uri).toMatch(/\.webm$/);
    await app.close();
  });

  it('rejects and drains a multipart upload for a missing Space', async () => {
    const app = await buildApp();
    const { payload, headers } = multipartBody('orphan.png', 'image/png', png);

    const upload = await app.inject({
      method: 'POST',
      url: '/canvas/missing/artifact/image',
      payload,
      headers,
    });

    expect(upload.statusCode).toBe(500);
    expect(await space('missing').artifacts.list()).toEqual([]);
    await app.close();
  });

  it('drains a multipart upload queued behind Space deletion without recreating blobs', async () => {
    const blocker = installDeleteBlock('c1');
    const app = await buildApp();
    try {
      const deleting = deleteCanvas('c1');
      await blocker.deleteStarted;

      const { payload, headers } = multipartBody(
        'too-late.png',
        'image/png',
        png,
      );
      let uploadSettled = false;
      const uploading = app
        .inject({
          method: 'POST',
          url: '/canvas/c1/artifact/image',
          payload,
          headers,
        })
        .finally(() => {
          uploadSettled = true;
        });

      // The upload is held at lifecycle admission while deletion owns the
      // Space. Its body must later be drained when the post-delete record
      // recheck rejects before the BlobStore sees the stream.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(uploadSettled).toBe(false);
      expect(blocker.putCalls()).toBe(0);

      blocker.releaseDelete();
      await expect(deleting).resolves.toBe(true);
      const upload = await uploading;
      expect(upload.statusCode).toBe(500);
      expect(blocker.putCalls()).toBe(0);
      expect(await space('c1').artifacts.list()).toEqual([]);
    } finally {
      blocker.releaseDelete();
      blocker.restore();
      await app.close();
    }
  });

  it('serves a byte range so media nodes can seek', async () => {
    const app = await buildApp();
    await space('c1').artifacts.put('a.png', png);

    const res = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/a.png',
      headers: { range: 'bytes=2-5' },
    });

    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.toString()).toBe('2345');
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    await app.close();
  });

  it('answers 304 for an unchanged artifact', async () => {
    const app = await buildApp();
    await space('c1').artifacts.put('a.png', png);

    const first = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/a.png',
    });
    const res = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/a.png',
      headers: { 'if-none-match': first.headers['etag'] as string },
    });

    expect(res.statusCode).toBe(304);
    await app.close();
  });

  it('404s a missing artifact', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/nope.png',
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('does not disguise a blob backend failure as a 404', async () => {
    const current = getStorage();
    const failingBlobs: BlobStore = {
      kind: 'disk',
      async init() {},
      async health() {
        return { ok: false, kind: 'disk' };
      },
      async close() {},
      space() {
        const unavailable = {
          async head() {
            throw new Error('blob backend unavailable');
          },
        } as unknown as BlobScope;
        return {
          artifacts: unavailable,
          guide: unavailable,
          memory: unavailable,
          uploads: unavailable,
          held: unavailable,
        };
      },
    };
    const restore = setStorageForTesting({ ...current, blobs: failingBlobs });
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/artifact/a.png',
      });
      expect(res.statusCode).toBe(500);
    } finally {
      await app.close();
      restore();
    }
  });

  it('rejects an unknown upload type', async () => {
    const app = await buildApp();
    const { payload, headers } = multipartBody('x.bin', 'application/x', png);
    const res = await app.inject({
      method: 'POST',
      url: '/canvas/c1/artifact/hologram',
      payload,
      headers,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('clones an artifact into another canvas under a fresh key', async () => {
    const app = await buildApp();
    await space('src-canvas').artifacts.put('a.png', png);

    const res = await app.inject({
      method: 'POST',
      url: '/canvas/dst-canvas/artifact/clone-from',
      payload: { srcCanvasId: 'src-canvas', srcKey: 'a.png' },
    });

    expect(res.statusCode).toBe(200);
    const { uri } = res.json() as { uri: string };
    expect(uri).not.toBe('a.png');
    expect(uri).toMatch(/\.png$/);

    // Destination owns its own copy; the source is untouched.
    expect(await space('dst-canvas').artifacts.read(uri)).toEqual(png);
    expect(await space('src-canvas').artifacts.read('a.png')).toEqual(png);

    await app.close();
  });

  it('404s a clone whose source is missing', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/canvas/dst-canvas/artifact/clone-from',
      payload: { srcCanvasId: 'src-canvas', srcKey: 'gone.png' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('preflights artifact existence via ?check=true without streaming bytes', async () => {
    const app = await buildApp();
    await space('c1').artifacts.put('doc.pdf', png);

    const existing = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/doc.pdf?check=true',
    });
    expect(existing.statusCode).toBe(204);
    expect(existing.rawPayload.length).toBe(0);

    const missing = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/missing.pdf?check=true',
    });
    expect(missing.statusCode).toBe(404);

    await app.close();
  });

  it('serves ?download=1 with RFC 5987 attachment disposition and canonical extension', async () => {
    const app = await buildApp();
    await space('c1').artifacts.put('art_q3.pdf', png);

    // Non-ASCII stem without extension preserves canonical `.pdf`.
    const renamed = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/art_q3.pdf?download=1&filename=${encodeURIComponent('季度报告')}`,
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.rawPayload).toEqual(png);
    expect(renamed.headers['content-disposition']).toBe(
      `attachment; filename="____.pdf"; filename*=UTF-8''${encodeURIComponent('季度报告.pdf')}`,
    );

    // Upload-seeded label that already ends with `.pdf` is not doubled.
    const seeded = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/art_q3.pdf?download=1&filename=${encodeURIComponent('report.PDF')}`,
    });
    expect(seeded.statusCode).toBe(200);
    expect(seeded.headers['content-disposition']).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );

    // Mismatched extension cannot spoof the stored artifact's canonical extension.
    const spoofed = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/art_q3.pdf?download=1&filename=${encodeURIComponent('installer.exe')}`,
    });
    expect(spoofed.statusCode).toBe(200);
    expect(spoofed.headers['content-disposition']).toBe(
      `attachment; filename="installer.exe.pdf"; filename*=UTF-8''installer.exe.pdf`,
    );

    // 416 error responses do not attach Content-Disposition.
    const invalidRange = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/art_q3.pdf?download=1&filename=report',
      headers: { range: 'bytes=999-1000' },
    });
    expect(invalidRange.statusCode).toBe(416);
    expect(invalidRange.headers['content-disposition']).toBeUndefined();

    await app.close();
  });

  it('keeps inline HTML extraction for .mhtml while serving raw MHTML bytes on ?download=1', async () => {
    const app = await buildApp();
    const archive = wrapAsMhtml(
      '<!doctype html><html><body><h1>Saved Page</h1></body></html>',
      'https://example.com/article',
      'Example Article',
    );
    await space('c1').artifacts.put('snap_1.mhtml', archive);

    const inlineRes = await app.inject({
      method: 'GET',
      url: '/canvas/c1/artifact/snap_1.mhtml',
    });
    expect(inlineRes.statusCode).toBe(200);
    expect(inlineRes.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(inlineRes.headers['content-disposition']).toBeUndefined();
    expect(inlineRes.body).toContain('<h1>Saved Page</h1>');
    expect(inlineRes.body).toContain(
      '<base href="https://example.com/article"',
    );

    const downloadRes = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/snap_1.mhtml?download=1&filename=${encodeURIComponent('网页快照')}`,
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers['content-type']).toBe('message/rfc822');
    expect(downloadRes.headers['content-disposition']).toBe(
      `attachment; filename="____.mhtml"; filename*=UTF-8''${encodeURIComponent('网页快照.mhtml')}`,
    );
    expect(downloadRes.rawPayload).toEqual(archive);

    await app.close();
  });

  it('adds the page probe to a stored page only when asked', async () => {
    const app = await buildApp();
    const page = Buffer.from(
      '<!doctype html><html><body><p>Hello</p></body></html>',
    );
    const { payload, headers } = multipartBody('page.html', 'text/html', page);
    const upload = await app.inject({
      method: 'POST',
      url: '/canvas/c1/artifact/html',
      payload,
      headers,
    });
    expect(upload.statusCode).toBe(200);
    const { uri } = upload.json() as { uri: string };

    const stored = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/${uri}`,
    });
    expect(stored.rawPayload).toEqual(page);

    const framed = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/${uri}?probe=1`,
    });
    expect(framed.statusCode).toBe(200);
    expect(framed.headers['content-type']).toBe('text/html; charset=utf-8');
    // Still an opaque origin: the probe adds no privilege.
    expect(framed.headers['content-security-policy']).toContain('sandbox');
    expect(framed.body).toContain(
      '<p>Hello</p></body></html><script data-huabu-page-probe>',
    );
    expect(framed.body.endsWith('</script>')).toBe(true);

    // A download is the file as stored, whatever else is asked.
    const download = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/${uri}?probe=1&download=1`,
    });
    expect(download.rawPayload).toEqual(page);

    // Only a page takes the probe.
    const png = Buffer.from('0123456789');
    const image = multipartBody('shot.png', 'image/png', png);
    const uploaded = await app.inject({
      method: 'POST',
      url: '/canvas/c1/artifact/image',
      payload: image.payload,
      headers: image.headers,
    });
    const other = await app.inject({
      method: 'GET',
      url: `/canvas/c1/artifact/${(uploaded.json() as { uri: string }).uri}?probe=1`,
    });
    expect(other.rawPayload).toEqual(png);

    await app.close();
  });
});
