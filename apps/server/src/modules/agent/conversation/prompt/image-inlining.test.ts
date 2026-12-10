// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

const fetchImage = vi.hoisted(() => vi.fn());
vi.mock('../../../security/outbound.js', () => ({ outboundFetch: fetchImage }));

import {
  MAX_DOWNSCALE_SOURCE_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  resolveImageUrl,
} from './image-inlining.js';
import {
  dataUrl,
  noiseJpeg,
  paddedPng,
} from '../../../../test-support/images.js';

// 1x1 transparent PNG; the bytes are irrelevant to the media-type gate,
// they only have to be valid base64.
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('resolveImageUrl media-type gate', () => {
  it('inlines a data URL whose type every vision provider accepts', async () => {
    const resolved = await resolveImageUrl(
      `data:image/png;base64,${TINY_PNG_B64}`,
      null,
    );
    expect(resolved).toEqual({
      kind: 'inline',
      data: TINY_PNG_B64,
      mimeType: 'image/png',
    });
  });

  it.each(['image/avif', 'image/bmp', 'image/svg+xml'])(
    'skips %s instead of letting the provider reject the whole request',
    async (mimeType) => {
      const resolved = await resolveImageUrl(
        `data:${mimeType};base64,${TINY_PNG_B64}`,
        null,
      );
      expect(resolved).toEqual({
        kind: 'skipped',
        reason: 'unsupported_type',
        mimeType,
      });
    },
  );

  it('skips artifact bytes whose extension had no known image type', async () => {
    // `resolveArtifactImageUrl` no longer guesses `image/png` for unknown
    // extensions, so these bytes must be dropped rather than mislabelled.
    const resolved = await resolveImageUrl(
      `data:application/octet-stream;base64,${TINY_PNG_B64}`,
      null,
    );
    expect(resolved).toEqual({
      kind: 'skipped',
      reason: 'unsupported_type',
      mimeType: 'application/octet-stream',
    });
  });

  it('reports an unusable media type as such even when it is also oversized', async () => {
    const oversized = 'A'.repeat(MAX_INLINE_IMAGE_BYTES * 2);
    const resolved = await resolveImageUrl(
      `data:image/avif;base64,${oversized}`,
      null,
    );
    expect(resolved).toMatchObject({
      kind: 'skipped',
      reason: 'unsupported_type',
    });
  });

  it('carries the media type on a too-large outcome so callers can pick a recovery', async () => {
    const oversized = 'A'.repeat(MAX_INLINE_IMAGE_BYTES * 2);
    const resolved = await resolveImageUrl(
      `data:image/png;base64,${oversized}`,
      null,
    );
    expect(resolved).toMatchObject({
      kind: 'skipped',
      reason: 'too_large',
      mimeType: 'image/png',
    });
  });
});

describe('resolveImageUrl above the inline cap', () => {
  it('shrinks a JPEG that is too big instead of leaving it out', async () => {
    const photo = noiseJpeg(2400, 1800);
    expect(photo.length).toBeGreaterThan(MAX_INLINE_IMAGE_BYTES);

    const resolved = await resolveImageUrl(dataUrl(photo, 'image/jpeg'), null);

    expect(resolved).toMatchObject({
      kind: 'inline',
      mimeType: 'image/jpeg',
      downscaledFrom: { width: 2400, height: 1800, sizeBytes: photo.length },
    });
    if (resolved.kind === 'inline') {
      expect(Buffer.from(resolved.data, 'base64').length).toBeLessThanOrEqual(
        MAX_INLINE_IMAGE_BYTES,
      );
    }
  });

  it('shrinks a big image whose media type is written in another case', async () => {
    const photo = noiseJpeg(2400, 1800);
    const resolved = await resolveImageUrl(dataUrl(photo, 'image/JPEG'), null);
    expect(resolved).toMatchObject({
      kind: 'inline',
      mimeType: 'image/jpeg',
      downscaledFrom: { width: 2400, height: 1800 },
    });
  });

  it('sends an image within the cap exactly as it is', async () => {
    const resolved = await resolveImageUrl(
      `data:image/png;base64,${TINY_PNG_B64}`,
      null,
    );
    expect(resolved).toEqual({
      kind: 'inline',
      data: TINY_PNG_B64,
      mimeType: 'image/png',
    });
  });

  it('still leaves out an image too big to be worth reading', async () => {
    const huge = paddedPng(MAX_DOWNSCALE_SOURCE_BYTES + 1024 * 1024);
    expect(
      await resolveImageUrl(dataUrl(huge, 'image/png'), null),
    ).toMatchObject({
      kind: 'skipped',
      reason: 'too_large',
      mimeType: 'image/png',
    });
  });

  it('returns a big image untouched to a caller that raised the cap to shrink it itself', async () => {
    const photo = noiseJpeg(2400, 1800);
    const resolved = await resolveImageUrl(dataUrl(photo, 'image/jpeg'), null, {
      maxBytes: MAX_DOWNSCALE_SOURCE_BYTES,
    });
    expect(resolved).toMatchObject({ kind: 'inline', mimeType: 'image/jpeg' });
    expect(resolved).not.toHaveProperty('downscaledFrom');
  });
});

describe('resolveImageUrl reading from a URL', () => {
  it('does not read past the inline cap for a type it cannot shrink', async () => {
    let read = false;
    fetchImage.mockResolvedValue(
      new Response(
        // No read-ahead, so `pull` runs only when the body is actually read.
        new ReadableStream(
          {
            pull(controller) {
              read = true;
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        {
          headers: {
            'content-type': 'image/gif',
            'content-length': String(10 * 1024 * 1024),
          },
        },
      ),
    );

    const resolved = await resolveImageUrl('https://example.com/big.gif', null);

    expect(resolved).toMatchObject({
      kind: 'skipped',
      reason: 'too_large',
      sizeBytes: 10 * 1024 * 1024,
    });
    expect(read).toBe(false);
  });

  it('reads and shrinks a big image whose Content-Type carries parameters and spaces', async () => {
    const photo = noiseJpeg(2400, 1800);
    fetchImage.mockResolvedValue(
      new Response(new Uint8Array(photo), {
        headers: {
          'content-type': 'image/JPEG ; charset=binary',
          'content-length': String(photo.length),
        },
      }),
    );

    const resolved = await resolveImageUrl('https://example.com/odd.jpg', null);

    expect(resolved).toMatchObject({
      kind: 'inline',
      mimeType: 'image/jpeg',
      downscaledFrom: { width: 2400, height: 1800 },
    });
  });

  it('still reads a PNG or JPEG past the cap, to shrink it', async () => {
    const photo = noiseJpeg(2400, 1800);
    fetchImage.mockResolvedValue(
      new Response(new Uint8Array(photo), {
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(photo.length),
        },
      }),
    );

    const resolved = await resolveImageUrl('https://example.com/big.jpg', null);

    expect(resolved).toMatchObject({
      kind: 'inline',
      mimeType: 'image/jpeg',
      downscaledFrom: { width: 2400, height: 1800 },
    });
  });
});
