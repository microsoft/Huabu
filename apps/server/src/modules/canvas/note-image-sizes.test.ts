// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFile } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it, vi } from 'vitest';

import { noteImageSizesFor } from './note-image-sizes.js';
import { setRequestIdentity } from '../identity/request.js';
import { UNRESTRICTED_ACCESS } from '../identity/service.js';
import {
  backfillArtifactImageSizes,
  lookupImageSizes,
  publishImageArtifact,
  readImageSize,
} from '../storage/backends/blob/artifact-image-sizes.js';
import {
  createNamedWorkspace,
  createSpace,
  openWorkspace,
  space,
} from '../storage/index.js';
import {
  forEachProductProfile,
  mountTestWorkspace,
} from '../storage/testing.js';
import { runInWorkspace } from '../workspace/context.js';

import type { FastifyRequest } from 'fastify';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABDQottAAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_EXIF_6 = Buffer.from(
  'ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000' +
    'ffc0000b080028005003011100ffd9',
  'hex',
);

it('extracts oriented JPEG display dimensions without reading past the header budget', () => {
  expect(readImageSize(JPEG_EXIF_6)).toEqual({ width: 40, height: 80 });
  const padding = Buffer.concat([
    Buffer.from('ffe2ffff', 'hex'),
    Buffer.alloc(65533),
  ]);
  const lateHeader = Buffer.concat([
    JPEG_EXIF_6.subarray(0, 2),
    padding,
    padding,
    padding,
    padding,
    JPEG_EXIF_6.subarray(2),
  ]);
  expect(readImageSize(lateHeader)).toBeNull();
  expect(readImageSize(Buffer.from('not image bytes'))).toBeNull();
});

it('cancels a stalled image upload on a downstream write failure', async () => {
  const mounted = await mountTestWorkspace({
    structured: { kind: 'disk' },
    blobs: { kind: 'disk' },
  });
  const upload = new Readable({ read() {} });
  const failure = new Error('Write failed');
  let timedOut = false;
  const cleanup = setTimeout(() => {
    timedOut = true;
    upload.destroy();
  }, 1000);
  try {
    expect((await createSpace('owner')).ok).toBe(true);
    const blobs = mounted.storage.blobs.space('owner').artifacts;
    vi.spyOn(blobs, 'put').mockImplementationOnce(async (_name, body) => {
      if (Buffer.isBuffer(body)) throw new Error('Expected an upload stream');
      await pipeline(
        body,
        new Writable({
          write(_chunk, _encoding, callback) {
            setImmediate(() => callback(failure));
          },
        }),
      );
      throw new Error('Expected the pipeline to fail');
    });
    upload.push(PNG);
    const owner = space('owner');
    await expect(
      publishImageArtifact(owner, blobs, 'stalled.png', upload, 'workspace'),
    ).rejects.toBe(failure);
    expect(upload.destroyed).toBe(true);
    expect(timedOut).toBe(false);
    expect(await lookupImageSizes(owner, ['stalled.png'])).toEqual(new Map());
  } finally {
    clearTimeout(cleanup);
    upload.destroy();
    await mounted.close();
  }
});

it('backfills only the explicitly selected non-default SQL Workspace', async () => {
  const mounted = await mountTestWorkspace({
    structured: { kind: 'sqlite' },
    blobs: { kind: 'disk' },
  });
  try {
    const second = await openWorkspace(await createNamedWorkspace('Second'));
    const prepare = async (canvasId: string) => {
      expect((await createSpace(canvasId)).ok).toBe(true);
      await mounted.storage.blobs.space(canvasId).artifacts.put('old.png', PNG);
    };
    await prepare('first-space');
    await runInWorkspace(second, () => prepare('second-space'));

    const script = fileURLToPath(
      new URL(
        '../../../scripts/backfill-artifact-image-sizes.ts',
        import.meta.url,
      ),
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        '--workspace',
        second.handle.workspaceId,
        'second-space',
        'old.png',
      ],
      {
        env: {
          ...process.env,
          HUABU_DATA_DIR: mounted.workspacePath,
          HUABU_STRUCTURED_BACKEND: 'sqlite',
          HUABU_BLOB_BACKEND: 'disk',
        },
      },
    );
    expect(stdout).toContain('indexed: 1, skipped: 0');
    expect(await lookupImageSizes(space('first-space'), ['old.png'])).toEqual(
      new Map(),
    );
    expect(
      await runInWorkspace(second, () =>
        lookupImageSizes(space('second-space'), ['old.png']),
      ),
    ).toEqual(new Map([['old.png', { width: 1, height: 1 }]]));
  } finally {
    await mounted.close();
  }
});

forEachProductProfile((profile, label) => {
  it(`persists uploaded, copied and backfilled dimensions (${label})`, async () => {
    const mounted = await mountTestWorkspace(profile);
    try {
      await createSpace('owner');
      await createSpace('other');
      const owner = space('owner');
      const target = space('other');
      await owner.artifacts.put(
        'upload.jpg',
        Readable.from([JPEG_EXIF_6.subarray(0, 5), JPEG_EXIF_6.subarray(5)]),
      );
      const uploaded = await owner.artifacts.read('upload.jpg');
      if (!uploaded) throw new Error('Artifact was not published');
      expect(uploaded).toEqual(JPEG_EXIF_6);
      await target.artifacts.put('copy.jpg', uploaded);
      await mounted.storage.blobs.space('owner').artifacts.put('old.png', PNG);
      expect((await lookupImageSizes(owner, ['old.png'])).size).toBe(0);
      const open = vi.spyOn(owner.artifacts, 'open');
      const list = vi.spyOn(owner.artifacts, 'list');
      expect(
        await backfillArtifactImageSizes(owner, owner.artifacts, [
          'old.png',
          'old.png',
          'missing.png',
        ]),
      ).toEqual({ indexed: 1, skipped: 1 });
      expect(open.mock.calls).toEqual([
        ['old.png', { start: 0, end: 262143 }],
        ['missing.png', { start: 0, end: 262143 }],
      ]);
      open.mockClear();
      const canMany = vi.fn(async () => [false]);
      const request = { log: { warn: vi.fn() } } as unknown as FastifyRequest;
      setRequestIdentity(request, {
        principal: { principalId: 'reader', kind: 'user' },
        member: true,
        owner: false,
        access: { ...UNRESTRICTED_ACCESS, canMany },
      });
      const bodies = [
        '![one](upload.jpg) ![alias](/api/canvas/owner/artifact/upload.jpg)',
        '![legacy][id] ![foreign](/api/canvas/other/artifact/copy.jpg) ![external](https://example.test/other.png)\n\n[id]: old.png',
      ];
      expect(await noteImageSizesFor(request, owner, bodies)).toEqual({
        owner: {
          'upload.jpg': { width: 40, height: 80 },
          'old.png': { width: 1, height: 1 },
        },
      });
      expect(canMany).toHaveBeenCalledExactlyOnceWith('read', [
        { type: 'space', id: 'other' },
      ]);
      expect(open).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      await mounted.reopen();
      expect(await lookupImageSizes(space('other'), ['copy.jpg'])).toEqual(
        new Map([['copy.jpg', { width: 40, height: 80 }]]),
      );
      expect(await lookupImageSizes(space('owner'), ['old.png'])).toEqual(
        new Map([['old.png', { width: 1, height: 1 }]]),
      );
    } finally {
      await mounted.close();
    }
  });
});
