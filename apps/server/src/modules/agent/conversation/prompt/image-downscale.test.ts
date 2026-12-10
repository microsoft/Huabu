// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Resvg } from '@resvg/resvg-wasm';
import { describe, expect, it, vi } from 'vitest';

import {
  applyOrientation,
  downscaleForVision,
  MAX_DECODE_PIXELS,
  readJpegOrientation,
  VISION_MAX_EDGE,
} from './image-downscale.js';
import {
  jpegPixel,
  noiseJpeg,
  paddedPng,
  pngClaimingSize,
  pngWithCorruptPixels,
  redBlueJpeg,
  withExifOrientation,
} from '../../../../test-support/images.js';

const FOUR_MB = 4 * 1024 * 1024;

describe('downscaleForVision', () => {
  it('shrinks a big photo to a JPEG that fits and is no larger than a model looks at', async () => {
    const photo = noiseJpeg(2400, 1800);
    // The test is only meaningful when the photo is over the cap to begin with.
    expect(photo.length).toBeGreaterThan(FOUR_MB);

    const reduced = await downscaleForVision(photo, 'image/jpeg', FOUR_MB);

    expect(reduced).not.toBeNull();
    expect(reduced?.mimeType).toBe('image/jpeg');
    expect(reduced?.data.length).toBeLessThanOrEqual(FOUR_MB);
    expect(
      Math.max(reduced?.width ?? 0, reduced?.height ?? 0),
    ).toBeLessThanOrEqual(VISION_MAX_EDGE);
    expect(reduced?.from).toEqual({ width: 2400, height: 1800 });
  });

  it('keeps a PNG a PNG when the reduced image is small, and drops what made the file big', async () => {
    const reduced = await downscaleForVision(
      paddedPng(5 * 1024 * 1024),
      'image/png',
      FOUR_MB,
    );

    expect(reduced?.mimeType).toBe('image/png');
    expect(reduced?.data.length).toBeLessThan(1024 * 1024);
    // An image that is already small is not enlarged.
    expect([reduced?.width, reduced?.height]).toEqual([64, 48]);
  });

  it('turns a photo upright from its EXIF orientation', async () => {
    // Left half red, right half blue, taken with the phone turned: orientation 6
    // means the picture has to be turned 90 degrees clockwise, left edge to top.
    const turned = withExifOrientation(redBlueJpeg(400, 200), 6);

    const reduced = await downscaleForVision(turned, 'image/jpeg', FOUR_MB);

    expect([reduced?.width, reduced?.height]).toEqual([200, 400]);
    const upright = reduced?.data ?? Buffer.alloc(0);
    const top = jpegPixel(upright, 100, 20);
    const bottom = jpegPixel(upright, 100, 380);
    expect(top.r).toBeGreaterThan(200);
    expect(top.b).toBeLessThan(60);
    expect(bottom.b).toBeGreaterThan(200);
    expect(bottom.r).toBeLessThan(60);
  });

  it('declines what it cannot reduce', async () => {
    // A type other than PNG and JPEG.
    expect(
      await downscaleForVision(Buffer.from('GIF89a'), 'image/gif', FOUR_MB),
    ).toBeNull();
    // Bytes that are not the image they claim to be.
    expect(
      await downscaleForVision(Buffer.alloc(1024), 'image/png', FOUR_MB),
    ).toBeNull();
    // A small file that would decode to more pixels than it will take.
    expect(
      await downscaleForVision(
        pngClaimingSize(10_000, MAX_DECODE_PIXELS / 10_000 + 1),
        'image/png',
        FOUR_MB,
      ),
    ).toBeNull();
  });

  it('reduces an image once however many turns carry it', async () => {
    const photo = noiseJpeg(1600, 1200);
    const first = await downscaleForVision(photo, 'image/jpeg', FOUR_MB);
    const second = await downscaleForVision(
      Buffer.from(photo),
      'image/jpeg',
      FOUR_MB,
    );
    expect(second).toBe(first);
  });
});

describe('downscaleForVision and the renderer', () => {
  it('frees the renderer and its result, whose WebAssembly memory nothing else releases', async () => {
    const realRender = Resvg.prototype.render;
    const renders = vi.spyOn(Resvg.prototype, 'render');
    const freedImages: unknown[] = [];
    renders.mockImplementation(function (this: InstanceType<typeof Resvg>) {
      const image = realRender.call(this);
      const free = image.free.bind(image);
      image.free = () => {
        freedImages.push(image);
        free();
      };
      return image;
    });
    const freedRenderers = vi.spyOn(Resvg.prototype, 'free');
    try {
      // Dimensions no other test uses, so it is not answered from the cache.
      await downscaleForVision(noiseJpeg(811, 607), 'image/jpeg', FOUR_MB);
      expect(renders.mock.calls.length).toBeGreaterThan(0);
      expect(freedRenderers).toHaveBeenCalledTimes(renders.mock.calls.length);
      expect(freedImages).toHaveLength(renders.mock.calls.length);
    } finally {
      renders.mockRestore();
      freedRenderers.mockRestore();
    }
  });

  it('does not pass off a blank picture for an image it could not decode', async () => {
    // The header is right, so its size reads fine, but the renderer skips a
    // decode that fails without an error and draws nothing.
    expect(
      await downscaleForVision(pngWithCorruptPixels(), 'image/png', FOUR_MB),
    ).toBeNull();
  });
});

describe('downscaleForVision and the event loop', () => {
  it('lets the event loop run before each reduction it queues', async () => {
    const turns = vi.spyOn(globalThis, 'setImmediate');
    try {
      // Different images, so neither is answered from the cache or by the other.
      await Promise.all([
        downscaleForVision(noiseJpeg(703, 509, 90), 'image/jpeg', FOUR_MB),
        downscaleForVision(noiseJpeg(709, 521, 90), 'image/jpeg', FOUR_MB),
        downscaleForVision(noiseJpeg(719, 523, 90), 'image/jpeg', FOUR_MB),
      ]);
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      turns.mockRestore();
    }
  });
});

describe('downscaleForVision under concurrency', () => {
  it('waits for a reduction already under way instead of repeating it', async () => {
    const photo = noiseJpeg(1600, 1200, 90);
    // Two requests for the same image before either has finished.
    const [first, second] = await Promise.all([
      downscaleForVision(photo, 'image/jpeg', FOUR_MB),
      downscaleForVision(Buffer.from(photo), 'image/jpeg', FOUR_MB),
    ]);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });
});

describe('readJpegOrientation', () => {
  it('reads the orientation a phone writes and treats anything else as upright', () => {
    const plain = redBlueJpeg(40, 20);
    expect(readJpegOrientation(plain)).toBe(1);
    for (const orientation of [2, 3, 6, 8]) {
      expect(readJpegOrientation(withExifOrientation(plain, orientation))).toBe(
        orientation,
      );
    }
    expect(readJpegOrientation(Buffer.from('not a jpeg'))).toBe(1);
    // An orientation outside 1 to 8 is not one.
    expect(readJpegOrientation(withExifOrientation(plain, 9))).toBe(1);
  });
});

describe('applyOrientation', () => {
  // A 2x1 picture, A on the left and B on the right.
  const A = [255, 0, 0, 255];
  const B = [0, 0, 255, 255];
  const picture = () => Buffer.from([...A, ...B]);
  const colours = (out: { data: Buffer }) =>
    [0, 4].map((at) => (out.data[at] === 255 ? 'A' : 'B')).join('');

  it.each([
    [1, 'AB', [2, 1]],
    [2, 'BA', [2, 1]],
    [3, 'BA', [2, 1]],
    [4, 'AB', [2, 1]],
    // The next four turn it on its side, so it is one pixel wide and two high.
    [5, 'AB', [1, 2]],
    [6, 'AB', [1, 2]],
    [7, 'BA', [1, 2]],
    [8, 'BA', [1, 2]],
  ])('orientation %i gives %s at %j', (orientation, order, size) => {
    const out = applyOrientation(picture(), 2, 1, orientation as number);
    expect(colours(out)).toBe(order);
    expect([out.width, out.height]).toEqual(size);
  });
});
