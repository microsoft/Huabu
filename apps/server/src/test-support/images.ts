// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { crc32 } from 'node:zlib';

import { encode, decode } from 'jpeg-js';

/** A 64x48 solid PNG. */
export const PNG_64X48_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARUlEQVR42u3PAQkAMAgAMH04g5nOWG8hCFuDZfXEZS+OExAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQENjzAXg/AfBP20FMAAAAAElFTkSuQmCC';

/** A JPEG of random pixels: it compresses badly, so a modest size makes a big file. */
export function noiseJpeg(width: number, height: number, quality = 92): Buffer {
  const data = Buffer.alloc(width * height * 4);
  let state = 123456789;
  for (let at = 0; at < data.length; at += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[at] = state & 0xff;
    data[at + 1] = (state >>> 8) & 0xff;
    data[at + 2] = (state >>> 16) & 0xff;
    data[at + 3] = 255;
  }
  return Buffer.from(encode({ data, width, height }, quality).data);
}

/** A JPEG, left half red and right half blue. */
export function redBlueJpeg(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const left = x < width / 2;
      data[at] = left ? 255 : 0;
      data[at + 2] = left ? 0 : 255;
      data[at + 3] = 255;
    }
  }
  return Buffer.from(encode({ data, width, height }, 90).data);
}

/** The JPEG with an EXIF segment that sets its orientation, as a phone does. */
export function withExifOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0);
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xffe1, 0);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), header, body, jpeg.subarray(2)]);
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** The 64x48 PNG with an ancillary text chunk added: still 64x48, but a big file. */
export function paddedPng(bytes: number): Buffer {
  const original = Buffer.from(PNG_64X48_BASE64, 'base64');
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
export function pngClaimingSize(width: number, height: number): Buffer {
  const original = Buffer.from(PNG_64X48_BASE64, 'base64');
  original.writeUInt32BE(width, 16);
  original.writeUInt32BE(height, 20);
  original.writeUInt32BE(crc32(original.subarray(12, 29)) >>> 0, 29);
  return original;
}

/** The colour of the pixel at (x, y) of a JPEG. */
export function jpegPixel(
  jpeg: Buffer,
  x: number,
  y: number,
): { r: number; g: number; b: number } {
  const image = decode(jpeg, { useTArray: true });
  const at = (y * image.width + x) * 4;
  return { r: image.data[at], g: image.data[at + 1], b: image.data[at + 2] };
}

export const dataUrl = (bytes: Buffer, mimeType: string): string =>
  `data:${mimeType};base64,${bytes.toString('base64')}`;

/** The 64x48 PNG with its pixel data damaged, so the header is right but it cannot be decoded. */
export function pngWithCorruptPixels(): Buffer {
  const original = Buffer.from(PNG_64X48_BASE64, 'base64');
  // The signature and the header chunk take 33 bytes; the next chunk is the pixel data.
  original.fill(0xff, 41, 61);
  return original;
}
