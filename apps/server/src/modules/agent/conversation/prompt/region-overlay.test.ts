// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { crc32 } from 'node:zlib';

import { Resvg } from '@resvg/resvg-wasm';
import { describe, expect, it, vi } from 'vitest';

import { regionOverlayParts, renderRegionOverlay } from './region-overlay.js';

import type { QuotedComment } from '@huabu/shared';

/** A 64x48 solid PNG. */
const PNG_64X48 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARUlEQVR42u3PAQkAMAgAMH04g5nOWG8hCFuDZfXEZS+OExAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQENjzAXg/AfBP20FMAAAAAElFTkSuQmCC';
/** A 1x1 GIF, a format whose size the renderer does not read. */
const GIF_1X1 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const png = (base64: string) => Buffer.from(base64, 'base64');

const chunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
};

/** The 64x48 PNG with an ancillary text chunk of `bytes` added: still 64x48, but a big file. */
function paddedPng(bytes: number): Buffer {
  const original = png(PNG_64X48);
  const end = original.length - 12; // the IEND chunk
  return Buffer.concat([
    original.subarray(0, end),
    chunk(
      'tEXt',
      Buffer.concat([Buffer.from('pad\0'), Buffer.alloc(bytes, 97)]),
    ),
    original.subarray(end),
  ]);
}

/** The 64x48 PNG with the size in its header changed, so it claims to be huge. */
function claimingSize(width: number, height: number): Buffer {
  const original = Buffer.from(png(PNG_64X48));
  original.writeUInt32BE(width, 16);
  original.writeUInt32BE(height, 20);
  original.writeUInt32BE(crc32(original.subarray(12, 29)) >>> 0, 29);
  return original;
}

const region = (nodeId: string, src: string, x: number): QuotedComment => ({
  quote: 'Mockup',
  comment: 'Here',
  contextBefore: '',
  contextAfter: '',
  source: {
    kind: 'image',
    canvasId: 'space',
    nodeId,
    src,
    region: { x, y: 0.1, width: 0.3, height: 0.3 },
  },
});

const textComment: QuotedComment = {
  quote: 'A passage',
  comment: 'First',
  contextBefore: '',
  contextAfter: '',
};

describe('renderRegionOverlay', () => {
  it('draws on the image at its own size and returns a PNG', async () => {
    const out = await renderRegionOverlay(png(PNG_64X48), 'image/png', [
      { number: 2, region: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
      { number: 3, region: { x: 0.5, y: 0.5, width: 0.4, height: 0.4 } },
    ]);
    expect(out).not.toBeNull();
    expect(out?.subarray(1, 4).toString()).toBe('PNG');
    expect(out?.readUInt32BE(16)).toBe(64);
    expect(out?.readUInt32BE(20)).toBe(48);
  });

  it('frees the renderer, whose WebAssembly memory nothing else releases', async () => {
    const freed = vi.spyOn(Resvg.prototype, 'free');
    try {
      await renderRegionOverlay(png(PNG_64X48), 'image/png', [
        { number: 1, region: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
      ]);
      expect(freed).toHaveBeenCalledTimes(1);
    } finally {
      freed.mockRestore();
    }
  });

  it('declines an image whose size it cannot read', async () => {
    expect(
      await renderRegionOverlay(png(GIF_1X1), 'image/gif', [
        { number: 1, region: { x: 0, y: 0, width: 1, height: 1 } },
      ]),
    ).toBeNull();
  });
});

describe('regionOverlayParts', () => {
  const src = `data:image/png;base64,${PNG_64X48}`;
  const gif = `data:image/gif;base64,${GIF_1X1}`;
  const captionsOf = (parts: Awaited<ReturnType<typeof regionOverlayParts>>) =>
    parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));

  it('makes one overlay per image, numbered by comment position', async () => {
    const parts = await regionOverlayParts(
      [
        textComment,
        region('image-1', src, 0.1),
        region('image-1', src, 0.5),
        region('image-2', src, 0.2),
      ],
      'space',
    );
    expect(parts.filter((part) => part.type === 'image')).toHaveLength(2);
    const captions = captionsOf(parts);
    expect(captions[0]).toContain(
      'name="Image comments 1, 2: the image with each commented region outlined and numbered" origin="image-1"',
    );
    expect(captions[1]).toContain(
      'name="Image comment 3: the image with the commented region outlined and numbered" origin="image-2"',
    );
  });

  it('sends the image as it is when it cannot be drawn on', async () => {
    expect(
      await regionOverlayParts([region('image-1', gif, 0.1)], 'space'),
    ).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          'Image comment 1: the image (region outlines unavailable)',
        ),
      },
      { type: 'image', data: GIF_1X1, mimeType: 'image/gif' },
    ]);
  });

  it('says why an image that cannot be sent is missing', async () => {
    const huge = `data:image/png;base64,${Buffer.alloc(5 * 1024 * 1024).toString('base64')}`;
    const svg = 'data:image/svg+xml;base64,PHN2Zy8+';
    const parts = await regionOverlayParts(
      [region('image-1', huge, 0.1), region('image-2', svg, 0.1)],
      'space',
    );
    const text = captionsOf(parts).join('\n');
    expect(parts.some((part) => part.type === 'image')).toBe(false);
    expect(text).toContain('name="Image comment 1: the commented image"');
    expect(text).toContain('origin="image-1"');
    expect(text).toContain('exceeds');
    expect(text).toContain('name="Image comment 2: the commented image"');
    expect(text).toContain('origin="image-2"');
    expect(text).toContain('not accepted by vision models');
  });

  it('has nothing for whole-image and text comments', async () => {
    expect(
      await regionOverlayParts(
        [
          textComment,
          {
            ...textComment,
            source: {
              kind: 'image',
              canvasId: 'space',
              nodeId: 'image-1',
              src,
            },
          },
        ],
        'space',
      ),
    ).toEqual([]);
  });

  it('names a whole-image comment on the same image in the overlay caption', async () => {
    const whole: QuotedComment = {
      ...region('image-1', src, 0.1),
      source: {
        kind: 'image',
        canvasId: 'space',
        nodeId: 'image-1',
        src,
      },
    };
    const parts = await regionOverlayParts(
      [region('image-1', src, 0.1), whole],
      'space',
    );
    expect(captionsOf(parts).join('\n')).toContain('Image comments 1, 2:');
  });

  it('draws the overlay from a source larger than the inline cap', async () => {
    // The overlay is shrunk before it is sent, so a big source must not lose
    // its pixels to the cap that applies to an image sent as it is.
    const big = `data:image/png;base64,${paddedPng(5 * 1024 * 1024).toString('base64')}`;
    const parts = await regionOverlayParts(
      [region('image-1', big, 0.1)],
      'space',
    );
    const images = parts.filter((part) => part.type === 'image');
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ mimeType: 'image/png' });
    expect(captionsOf(parts).join('\n')).toContain(
      'the image with the commented region outlined and numbered',
    );
    expect(captionsOf(parts).join('\n')).not.toContain('omitted from vision');
  });

  it('says why a source too big even to draw from is missing', async () => {
    const huge = `data:image/png;base64,${paddedPng(21 * 1024 * 1024).toString('base64')}`;
    const parts = await regionOverlayParts(
      [region('image-1', huge, 0.1)],
      'space',
    );
    expect(parts.some((part) => part.type === 'image')).toBe(false);
    expect(captionsOf(parts).join('\n')).toContain('omitted from vision');
  });

  it('does not send a big original when the overlay cannot be drawn', async () => {
    // A JPEG-sized-up GIF stand-in: a big file whose size the renderer cannot read.
    const big = Buffer.concat([png(GIF_1X1), Buffer.alloc(5 * 1024 * 1024)]);
    const parts = await regionOverlayParts(
      [
        region(
          'image-1',
          `data:image/gif;base64,${big.toString('base64')}`,
          0.1,
        ),
      ],
      'space',
    );
    expect(parts.some((part) => part.type === 'image')).toBe(false);
  });
});

describe('renderRegionOverlay source size', () => {
  it('declines an image that claims more pixels than it will decode', async () => {
    expect(
      await renderRegionOverlay(claimingSize(20000, 20000), 'image/png', [
        { number: 1, region: { x: 0, y: 0, width: 0.5, height: 0.5 } },
      ]),
    ).toBeNull();
  });
});
