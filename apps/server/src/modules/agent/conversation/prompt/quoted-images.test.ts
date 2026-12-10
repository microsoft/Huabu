// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderQuotedComments } from './quoted-comments.js';
import {
  MAX_QUOTED_IMAGE_BYTES,
  quotedImageParts,
  quotedImages,
  quotedImagesLine,
} from './quoted-images.js';

import type * as ImageInlining from './image-inlining.js';
import type { QuotedComment } from '@huabu/shared';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('./image-inlining.js', async (original) => ({
  ...(await original<typeof ImageInlining>()),
  resolveImageUrl: resolve,
}));

const A = 'artifact-910692e1-810c-4bdf-ac77-53b2f6893cb1.png';
const B = 'artifact-5bf727a3-96fa-4336-a111-0a1b2c3d4e5f.png';

const comment = (quote: string, canvasId = 'space'): QuotedComment => ({
  quote,
  comment: 'Look',
  contextBefore: '',
  contextAfter: '',
  source: {
    kind: 'note',
    canvasId,
    nodeId: 'note',
    snapshotRevision: 'rev',
  },
});

const inline = (bytes: number) => ({
  kind: 'inline' as const,
  data: Buffer.alloc(bytes).toString('base64'),
  mimeType: 'image/png',
});

beforeEach(() => resolve.mockReset());

describe('quotedImages', () => {
  it('numbers each distinct image once, in order of appearance', () => {
    const { images, perComment } = quotedImages([
      comment(`Intro\n![](${A})\ntext ![alt](${B})`),
      comment(`Again ![](${A})`),
      comment('No images here'),
    ]);
    expect(images.map((image) => image.number)).toEqual([1, 2]);
    expect(perComment).toEqual([[1, 2], [1], []]);
  });

  it('ignores references that are not artifacts', () => {
    expect(
      quotedImages([
        comment(
          '![](https://example.com/a.png) ![](data:image/png;base64,AAAA)',
        ),
      ]).images,
    ).toEqual([]);
  });

  it('qualifies a bare key with the Space the comment was captured in', () => {
    const [image] = quotedImages([comment(`![](${A})`, 'other-space')]).images;
    expect(image?.url).toContain('other-space');
    expect(image?.url).toContain(A);
  });
});

describe('quotedImageParts', () => {
  it('names each image by its number and attaches its pixels', async () => {
    resolve.mockResolvedValue(inline(10));
    const parts = await quotedImageParts(
      [comment(`![](${A}) and ![](${B})`)],
      'space',
    );
    const texts = parts.flatMap((part) =>
      part.type === 'text' ? [part.text] : [],
    );
    expect(texts.join('\n')).toContain('Quoted image 1');
    expect(texts.join('\n')).toContain('Quoted image 2');
    expect(parts.filter((part) => part.type === 'image')).toHaveLength(2);
  });

  it('says when a quoted image was shrunk to fit, so the model knows detail may be missing', async () => {
    resolve.mockResolvedValue({
      ...inline(10),
      downscaledFrom: { width: 4000, height: 3000, sizeBytes: 9 * 1024 * 1024 },
    });
    const parts = await quotedImageParts([comment(`![](${A})`)], 'space');
    const texts = parts.flatMap((part) =>
      part.type === 'text' ? [part.text] : [],
    );
    expect(texts.join('\n')).toContain('scaled_from="4000x3000, 9.0 MB"');
  });

  it('stops attaching once the turn budget is spent and says how many were left', async () => {
    const big = Math.floor(MAX_QUOTED_IMAGE_BYTES * 0.6);
    resolve.mockResolvedValue(inline(big));
    const parts = await quotedImageParts(
      [comment(`![](${A}) ![](${B})`)],
      'space',
    );
    expect(parts.filter((part) => part.type === 'image')).toHaveLength(1);
    const note = parts.flatMap((part) =>
      part.type === 'text' ? [part.text] : [],
    );
    expect(note.join('\n')).toContain('1 more quoted image was not attached');
  });

  it('explains an image that cannot be sent instead of dropping it silently', async () => {
    resolve.mockResolvedValue({
      kind: 'skipped',
      reason: 'too_large',
      sizeBytes: 9 * 1024 * 1024,
      mimeType: 'image/png',
    });
    const parts = await quotedImageParts([comment(`![](${A})`)], 'space');
    const text = parts.flatMap((part) =>
      part.type === 'text' ? [part.text] : [],
    );
    expect(text.join('\n')).toContain('omitted from vision');
    expect(parts.some((part) => part.type === 'image')).toBe(false);
  });
});

it('says so when a quoted image cannot be read at all', async () => {
  resolve.mockResolvedValue({ kind: 'skipped', reason: 'fetch_failed' });
  const parts = await quotedImageParts([comment(`![](${A})`)], 'space');
  const text = parts.flatMap((part) =>
    part.type === 'text' ? [part.text] : [],
  );
  expect(text.join('\n')).toContain('Quoted image 1');
  expect(text.join('\n')).toContain('could not be read');
});

describe('the quoted comments block', () => {
  it('names the images each quote carries', () => {
    const block = renderQuotedComments([
      comment(`Before ![](${A}) after`),
      comment('Plain'),
    ]);
    expect(block).toContain('<quoted_images>Quoted image 1</quoted_images>');
    expect(block?.match(/<quoted_images>/g)).toHaveLength(1);
    expect(quotedImagesLine([])).toBeNull();
  });
});
