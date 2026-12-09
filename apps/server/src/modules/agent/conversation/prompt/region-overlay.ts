// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The one image an Agent sees for all of a turn's comments on the same Image
 * node: the bitmap with every commented region outlined and numbered after the
 * comment it belongs to. It is rendered here, at send time, because only now
 * are all of the turn's comments known; a comment cannot draw its neighbours
 * when it is written.
 */

import { Resvg } from '@resvg/resvg-wasm';

import { buildAttachmentParts } from './attachments.js';
import { MAX_INLINE_IMAGE_BYTES, resolveImageUrl } from './image-inlining.js';
import { escapeXmlAttr } from './node-element.js';
import {
  commentedImageKey,
  imageCommentNumbers,
  imageCommentNumbersByBitmap,
  imageCommentsCaption,
  qualifyImageUrl,
} from './quoted-comments.js';
import {
  ensureResvgReady,
  readImageDimensions,
} from '../../../canvas/snapshot-nodes.js';

import type { ContentPart } from './attachments.js';
import type { ImageRegion, QuotedComment } from '@huabu/shared';

/** Longest edge of the rendered overlay; larger images are scaled down. */
const OVERLAY_MAX_EDGE = 1568;
/**
 * Largest source the overlay is drawn from. It is shrunk before it is sent, so
 * unlike an image sent as it is, its size does not have to fit the inline cap.
 */
const OVERLAY_SOURCE_MAX_BYTES = 20 * 1024 * 1024;
/** Drawing decodes the source at full size, however small its file is. */
const OVERLAY_SOURCE_MAX_PIXELS = 64_000_000;
const OUTLINE_COLOR = '#e5484d';

export interface NumberedRegion {
  /** The comment's number, as the prompt names it ("Image comment N"). */
  number: number;
  region: ImageRegion;
}

/**
 * Seven-segment strokes per digit, in a 0..1 wide by 0..2 tall cell. Drawn as
 * lines because the renderer has no fonts to set text with.
 */
const SEGMENTS: Record<
  string,
  readonly (readonly [number, number, number, number])[]
> = (() => {
  const a = [0, 0, 1, 0] as const;
  const b = [1, 0, 1, 1] as const;
  const c = [1, 1, 1, 2] as const;
  const d = [0, 2, 1, 2] as const;
  const e = [0, 1, 0, 2] as const;
  const f = [0, 0, 0, 1] as const;
  const g = [0, 1, 1, 1] as const;
  return {
    '0': [a, b, c, d, e, f],
    '1': [b, c],
    '2': [a, b, g, e, d],
    '3': [a, b, g, c, d],
    '4': [f, g, b, c],
    '5': [a, f, g, c, d],
    '6': [a, f, g, e, c, d],
    '7': [a, b, c],
    '8': [a, b, c, d, e, f, g],
    '9': [a, b, c, d, f, g],
  };
})();

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

/** A filled badge with `number` drawn in it, centred at (x, y); sizes in px. */
function badge(number: number, x: number, y: number, radius: number): string {
  const digits = String(number).split('');
  const cellHeight = radius * 1.3;
  const cellWidth = cellHeight / 2;
  const gap = cellWidth * 0.5;
  const textWidth = digits.length * cellWidth + (digits.length - 1) * gap;
  const stroke = Math.max(1.5, radius * 0.17);
  const width = Math.max(radius * 2, textWidth + radius * 0.9);
  const strokes = digits
    .flatMap((digit, index) => {
      const left = x - textWidth / 2 + index * (cellWidth + gap);
      const top = y - cellHeight / 2;
      return (SEGMENTS[digit] ?? []).map(
        ([x1, y1, x2, y2]) =>
          `<line x1="${left + x1 * cellWidth}" y1="${top + (y1 * cellHeight) / 2}" x2="${left + x2 * cellWidth}" y2="${top + (y2 * cellHeight) / 2}"/>`,
      );
    })
    .join('');
  return (
    `<rect x="${x - width / 2}" y="${y - radius}" width="${width}" height="${radius * 2}" rx="${radius}" fill="${OUTLINE_COLOR}" stroke="#ffffff" stroke-width="${stroke}"/>` +
    `<g stroke="#ffffff" stroke-width="${stroke}" stroke-linecap="round" fill="none">${strokes}</g>`
  );
}

/**
 * Renders `bytes` with each region outlined and numbered. Null when the image
 * cannot be measured (only PNG and JPEG are) or drawn.
 */
export async function renderRegionOverlay(
  bytes: Buffer,
  mimeType: string,
  regions: readonly NumberedRegion[],
): Promise<Buffer | null> {
  const natural = readImageDimensions(bytes, mimeType);
  if (!natural || regions.length === 0) return null;
  if (natural.width * natural.height > OVERLAY_SOURCE_MAX_PIXELS) return null;
  try {
    await ensureResvgReady();
    const scale = Math.min(
      1,
      OVERLAY_MAX_EDGE / Math.max(natural.width, natural.height),
    );
    const width = Math.max(1, Math.round(natural.width * scale));
    const height = Math.max(1, Math.round(natural.height * scale));
    const line = Math.max(3, Math.max(width, height) / 300);
    const radius = Math.max(11, Math.max(width, height) / 70);
    const shapes = regions
      .map(({ number, region }) => {
        const x = region.x * width;
        const y = region.y * height;
        const w = region.width * width;
        const h = region.height * height;
        return (
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#ffffff" stroke-width="${line * 2}" stroke-linejoin="round"/>` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${OUTLINE_COLOR}" stroke-width="${line}" stroke-linejoin="round"/>` +
          badge(
            number,
            clamp(x + radius * 0.4, radius + 2, width - radius - 2),
            clamp(y + radius * 0.4, radius + 2, height - radius - 2),
            radius,
          )
        );
      })
      .join('');
    // Draw in output pixels; the bitmap is scaled to fill them.
    const href = `data:${mimeType};base64,${bytes.toString('base64')}`;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<image x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" href="${href}"/>` +
      shapes +
      `</svg>`;
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    return Buffer.from(resvg.render().asPng());
  } catch {
    return null;
  }
}

/**
 * The overlay image of each Image node the turn's region comments point at,
 * with its caption, as prompt parts. Comments are numbered by their position
 * among the image comments, matching the "Image comment N" the prompt names them by. An
 * image that cannot be resolved contributes nothing; one that cannot be drawn
 * on is sent as it is, with the regions left to their coordinates and crops.
 */
export async function regionOverlayParts(
  comments: readonly QuotedComment[] | undefined,
  canvasId: string | null,
): Promise<ContentPart[]> {
  type ImageSource = Extract<
    NonNullable<QuotedComment['source']>,
    { kind: 'image' }
  >;
  const groups = new Map<
    string,
    { source: ImageSource; regions: NumberedRegion[] }
  >();
  const numbers = imageCommentNumbers(comments);
  (comments ?? []).forEach((item, index) => {
    const source = item.source;
    if (source?.kind !== 'image' || !source.region) return;
    const key = commentedImageKey(source.canvasId, source.nodeId, source.src);
    const group = groups.get(key) ?? { source, regions: [] };
    group.regions.push({ number: numbers[index] ?? 0, region: source.region });
    groups.set(key, group);
  });

  const parts: ContentPart[] = [];
  const byBitmap = imageCommentNumbersByBitmap(comments);
  for (const [key, { source, regions }] of groups) {
    const caption = imageCommentsCaption(byBitmap.get(key) ?? []);
    const url = qualifyImageUrl(source, source.src);
    // An authorization failure on the source Space must abort the turn, as it
    // does for every other turn image, so it is not caught here.
    const resolved = await resolveImageUrl(url, canvasId, {
      maxBytes: OVERLAY_SOURCE_MAX_BYTES,
    });
    const sourceBytes =
      resolved.kind === 'inline'
        ? Math.floor((resolved.data.length * 3) / 4)
        : 0;
    let png: Buffer | null = null;
    if (resolved.kind === 'inline') {
      png = await renderRegionOverlay(
        Buffer.from(resolved.data, 'base64'),
        resolved.mimeType,
        regions,
      );
      // Drawing on a JPEG re-encodes it losslessly, which can outgrow the cap
      // the source passed.
      if (png && png.length > MAX_INLINE_IMAGE_BYTES) png = null;
    }
    // Without the overlay the image is sent as it is, which only fits when the
    // source itself is within the inline cap.
    if (
      resolved.kind !== 'inline' ||
      (!png && sourceBytes > MAX_INLINE_IMAGE_BYTES)
    ) {
      // Too large, or a type vision models reject: say so, with the recovery
      // advice, the way any other turn image does.
      parts.push(
        ...(await buildAttachmentParts(
          [
            {
              type: 'image',
              source: 'selection',
              originNodeId: source.nodeId,
              url,
              label: `${caption}: the commented image`,
            },
          ],
          canvasId,
        )),
      );
      continue;
    }
    const many = regions.length > 1;
    const label = png
      ? `${caption}: the image with ${many ? 'each commented region' : 'the commented region'} outlined and numbered`
      : `${caption}: the image (region outlines unavailable)`;
    parts.push({
      type: 'text',
      text: `<attachment type="image" name="${escapeXmlAttr(label)}" origin="${escapeXmlAttr(source.nodeId)}" />`,
    });
    parts.push(
      png
        ? { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }
        : { type: 'image', data: resolved.data, mimeType: resolved.mimeType },
    );
  }
  return parts;
}
