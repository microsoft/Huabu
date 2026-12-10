// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Reduces an image that is too big to send to a vision model.
 *
 * A model provider shrinks a large image itself before it looks at it, so the
 * extra bytes only cost request size and time, and a provider rejects a request
 * body that is too big outright. An image above the inline cap is therefore
 * shrunk to what a model would see anyway, instead of being left out.
 *
 * Everything here is WebAssembly or plain JavaScript, so it bundles into the
 * server's single file and needs no native add-on: `@resvg/resvg-wasm` decodes
 * and scales, `jpeg-js` encodes. Only PNG and JPEG are handled.
 */

import { createHash } from 'node:crypto';

import { Resvg } from '@resvg/resvg-wasm';
import { encode as encodeJpeg } from 'jpeg-js';

import {
  ensureResvgReady,
  readImageDimensions,
} from '../../../canvas/snapshot-nodes.js';

/** Longest edge of a reduced image, about what vision providers scale down to. */
export const VISION_MAX_EDGE = 1568;
/**
 * Most pixels an image may have to be decoded. Decoding expands the image to
 * four bytes a pixel however small the file is, so this bounds the memory a
 * single image can take.
 */
export const MAX_DECODE_PIXELS = 40_000_000;

/** A PNG that stays this small is kept as a PNG, which keeps text crisp. */
const PNG_KEEP_BYTES = 1.5 * 1024 * 1024;
const JPEG_QUALITIES = [85, 70, 55];
/** Fractions of {@link VISION_MAX_EDGE} to try when an image still does not fit. */
const SHRINK_STEPS = [1, 0.75, 0.5];
/** Reduced images kept so that a conversation's history does not redo the work every turn. */
const CACHE_MAX_BYTES = 48 * 1024 * 1024;

export interface DownscaledImage {
  data: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  /** The size the image had, as it is displayed. */
  from: { width: number; height: number };
}

/**
 * The EXIF orientation of a JPEG, 1 to 8, or 1 when it has none. The renderer
 * ignores it and a re-encoded JPEG carries no EXIF, so a photo taken upright on
 * a phone would otherwise come out on its side.
 */
export function readJpegOrientation(bytes: Buffer): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return 1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Markers without a length, then the start of the scan, where metadata ends.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return 1;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return 1;
    if (
      marker === 0xe1 &&
      bytes.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0'
    ) {
      return orientationOf(bytes.subarray(offset + 10, offset + 2 + length));
    }
    offset += 2 + length;
  }
  return 1;
}

function orientationOf(tiff: Buffer): number {
  const order = tiff.toString('latin1', 0, 2);
  if (tiff.length < 8 || (order !== 'II' && order !== 'MM')) return 1;
  const little = order === 'II';
  const u16 = (at: number) =>
    at >= 0 && at + 2 <= tiff.length
      ? little
        ? tiff.readUInt16LE(at)
        : tiff.readUInt16BE(at)
      : -1;
  const u32 = (at: number) =>
    at >= 0 && at + 4 <= tiff.length
      ? little
        ? tiff.readUInt32LE(at)
        : tiff.readUInt32BE(at)
      : -1;
  const first = u32(4);
  const count = u16(first);
  for (let index = 0; index < Math.min(count, 64); index++) {
    const entry = first + 2 + index * 12;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** Turns RGBA pixels upright for an EXIF orientation. */
export function applyOrientation(
  pixels: Buffer,
  width: number,
  height: number,
  orientation: number,
): { data: Buffer; width: number; height: number } {
  if (orientation < 2 || orientation > 8)
    return { data: pixels, width, height };
  const swaps = orientation >= 5;
  const outWidth = swaps ? height : width;
  const outHeight = swaps ? width : height;
  const source = new Uint32Array(
    pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.length),
  );
  const out = new Uint32Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      // Where the pixel at (x, y) of the upright image sits in the source.
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2:
          sx = width - 1 - x;
          sy = y;
          break;
        case 3:
          sx = width - 1 - x;
          sy = height - 1 - y;
          break;
        case 4:
          sx = x;
          sy = height - 1 - y;
          break;
        case 5:
          sx = y;
          sy = x;
          break;
        case 6:
          sx = y;
          sy = height - 1 - x;
          break;
        case 7:
          sx = width - 1 - y;
          sy = height - 1 - x;
          break;
        default:
          sx = width - 1 - y;
          sy = x;
      }
      out[y * outWidth + x] = source[sy * width + sx];
    }
  }
  return {
    data: Buffer.from(out.buffer),
    width: outWidth,
    height: outHeight,
  };
}

/** True when no pixel has any opacity, as when the renderer could not decode the image. */
function isBlank(pixels: Uint8Array): boolean {
  for (let at = 3; at < pixels.length; at += 4) {
    if (pixels[at] !== 0) return false;
  }
  return true;
}

/** Drops the transparency of premultiplied RGBA pixels by laying them on white. */
function flattenOnWhite(pixels: Buffer): Buffer {
  const out = Buffer.from(pixels);
  for (let at = 0; at < out.length; at += 4) {
    const gap = 255 - out[at + 3];
    out[at] = Math.min(255, out[at] + gap);
    out[at + 1] = Math.min(255, out[at + 1] + gap);
    out[at + 2] = Math.min(255, out[at + 2] + gap);
    out[at + 3] = 255;
  }
  return out;
}

async function reduce(
  bytes: Buffer,
  mimeType: string,
  maxBytes: number,
): Promise<DownscaledImage | null> {
  const natural = readImageDimensions(bytes, mimeType);
  if (!natural || natural.width * natural.height > MAX_DECODE_PIXELS) {
    return null;
  }
  await ensureResvgReady();
  const orientation =
    mimeType === 'image/jpeg' ? readJpegOrientation(bytes) : 1;
  const displayed =
    orientation >= 5
      ? { width: natural.height, height: natural.width }
      : natural;
  const href = `data:${mimeType};base64,${bytes.toString('base64')}`;
  for (const shrink of SHRINK_STEPS) {
    const scale = Math.min(
      1,
      (VISION_MAX_EDGE * shrink) / Math.max(natural.width, natural.height),
    );
    const width = Math.max(1, Math.round(natural.width * scale));
    const height = Math.max(1, Math.round(natural.height * scale));
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<image x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" href="${href}"/></svg>`;
    let pixels: Buffer;
    let pixelsWidth: number;
    let pixelsHeight: number;
    // The renderer and its result hold WebAssembly memory that nothing frees by
    // itself, and a leak here is the size of the image every time.
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    let rendered: ReturnType<InstanceType<typeof Resvg>['render']> | undefined;
    try {
      rendered = resvg.render();
      // A decode that fails inside the renderer is skipped without an error and
      // leaves the picture blank, which must not pass for the image.
      if (isBlank(rendered.pixels)) return null;
      if (mimeType === 'image/png') {
        const png = Buffer.from(rendered.asPng());
        if (png.length <= Math.min(PNG_KEEP_BYTES, maxBytes)) {
          return {
            data: png,
            mimeType: 'image/png',
            width: rendered.width,
            height: rendered.height,
            from: displayed,
          };
        }
      }
      pixels = flattenOnWhite(Buffer.from(rendered.pixels));
      pixelsWidth = rendered.width;
      pixelsHeight = rendered.height;
    } finally {
      rendered?.free();
      resvg.free();
    }
    const upright = applyOrientation(
      pixels,
      pixelsWidth,
      pixelsHeight,
      orientation,
    );
    for (const quality of JPEG_QUALITIES) {
      const jpeg = Buffer.from(
        encodeJpeg(
          { data: upright.data, width: upright.width, height: upright.height },
          quality,
        ).data,
      );
      if (jpeg.length <= maxBytes) {
        return {
          data: jpeg,
          mimeType: 'image/jpeg',
          width: upright.width,
          height: upright.height,
          from: displayed,
        };
      }
    }
  }
  return null;
}

// Decoding blocks the event loop, so one image is reduced at a time, and the
// loop gets a turn before each so that timers and sockets are still served when
// a turn carries several large images.
let queue: Promise<unknown> = Promise.resolve();
const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(yieldToEventLoop).then(work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** What a failed reduction is charged in the cache, so failures are bounded too. */
const FAILURE_COST_BYTES = 1024;

interface CacheEntry {
  value: DownscaledImage | null;
  cost: number;
}
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;
/** Reductions under way, so a second request for the same image waits for the first. */
const inFlight = new Map<string, Promise<DownscaledImage | null>>();

function remember(key: string, value: DownscaledImage | null): void {
  const previous = cache.get(key);
  if (previous) cacheBytes -= previous.cost;
  const cost = value ? value.data.length : FAILURE_COST_BYTES;
  cache.set(key, { value, cost });
  cacheBytes += cost;
  for (const [oldest, kept] of cache) {
    if (cacheBytes <= CACHE_MAX_BYTES || oldest === key) break;
    cache.delete(oldest);
    cacheBytes -= kept.cost;
  }
}

/**
 * The image shrunk to fit in `maxBytes`, or null when it cannot be: a type other
 * than PNG or JPEG, too many pixels to decode, or an image that will not decode.
 * Results are kept, so the same image is reduced once however many turns carry it.
 */
export async function downscaleForVision(
  bytes: Buffer,
  mimeType: string,
  maxBytes: number,
): Promise<DownscaledImage | null> {
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return null;
  const key = createHash('sha256')
    .update(bytes)
    .update(`${mimeType}:${maxBytes}`)
    .digest('hex');
  const kept = cache.get(key);
  if (kept) {
    // Refresh its place so the least recently used goes first.
    cache.delete(key);
    cacheBytes -= kept.cost;
    remember(key, kept.value);
    return kept.value;
  }
  const running = inFlight.get(key);
  if (running) return running;
  const reduction = serialized(() =>
    reduce(bytes, mimeType, maxBytes).catch(() => null),
  )
    .then((reduced) => {
      remember(key, reduced);
      return reduced;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, reduction);
  return reduction;
}
