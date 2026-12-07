// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { regionOverlayParts, renderRegionOverlay } from './region-overlay.js';

import type { QuotedComment } from '@huabu/shared';

/** A 64x48 solid PNG. */
const PNG_64X48 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARUlEQVR42u3PAQkAMAgAMH04g5nOWG8hCFuDZfXEZS+OExAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQENjzAXg/AfBP20FMAAAAAElFTkSuQmCC';
/** A 1x1 GIF, a format whose size the renderer does not read. */
const GIF_1X1 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const png = (base64: string) => Buffer.from(base64, 'base64');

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
      'name="Quoted comments 2, 3: the image with each commented region outlined and numbered" origin="image-1"',
    );
    expect(captions[1]).toContain(
      'name="Quoted comment 4: the image with the commented region outlined and numbered" origin="image-2"',
    );
  });

  it('sends the image as it is when it cannot be drawn on', async () => {
    expect(
      await regionOverlayParts([region('image-1', gif, 0.1)], 'space'),
    ).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          'Quoted comment 1: the image (region outlines unavailable)',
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
    expect(text).toContain('name="Quoted comment 1: the commented image"');
    expect(text).toContain('origin="image-1"');
    expect(text).toContain('exceeds');
    expect(text).toContain('name="Quoted comment 2: the commented image"');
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
});
