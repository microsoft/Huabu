// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  artifactApiPath,
  collectMarkdownArtifactRefs,
  parseArtifactRef,
} from '@huabu/shared';

import { buildAttachmentParts } from './attachments.js';
import { resolveImageUrl, scaledFromAttribute } from './image-inlining.js';
import { escapeXmlAttr, escapeXmlText } from './node-element.js';

import type { ContentPart } from './attachments.js';
import type { QuotedComment } from '@huabu/shared';

/**
 * Total size of the images a turn's quoted passages may attach. Each image is
 * still held to the single-image inline cap; this bounds many small ones.
 */
export const MAX_QUOTED_IMAGE_BYTES = 20 * 1024 * 1024;

export function quotedImageName(number: number): string {
  return `Quoted image ${number}`;
}

export interface QuotedImage {
  number: number;
  /** The reference qualified to the Space it was captured in. */
  url: string;
}

/**
 * The images the quoted passages carry, as Markdown references to artifacts,
 * numbered from 1 in order of first appearance. The same image quoted twice is
 * one image. `perComment[i]` lists the numbers found in comment i.
 */
export function quotedImages(comments: readonly QuotedComment[] | undefined): {
  images: QuotedImage[];
  perComment: number[][];
} {
  const images: QuotedImage[] = [];
  const numberOf = new Map<string, number>();
  const perComment = (comments ?? []).map((item) => {
    const found: number[] = [];
    for (const reference of collectMarkdownArtifactRefs(item.quote)) {
      const ref = parseArtifactRef(reference);
      if (!ref) continue;
      const url =
        ref.canvasId === null && item.source
          ? artifactApiPath(item.source.canvasId, ref.key)
          : reference;
      let number = numberOf.get(url);
      if (number === undefined) {
        number = images.length + 1;
        numberOf.set(url, number);
        images.push({ number, url });
      }
      if (!found.includes(number)) found.push(number);
    }
    return found;
  });
  return { images, perComment };
}

/**
 * The quoted images as prompt parts: each named by its number, then its pixels,
 * or the reason they are missing. Their paths are in the quotes themselves, so
 * an omitted image can still be read on demand. An image that cannot be
 * resolved contributes nothing; an authorization failure aborts the turn as it
 * does for every other turn image.
 */
export async function quotedImageParts(
  comments: readonly QuotedComment[] | undefined,
  canvasId: string | null,
): Promise<ContentPart[]> {
  const { images } = quotedImages(comments);
  const parts: ContentPart[] = [];
  let budget = MAX_QUOTED_IMAGE_BYTES;
  let skipped = 0;
  for (const image of images) {
    const name = quotedImageName(image.number);
    const resolved = await resolveImageUrl(image.url, canvasId);
    if (resolved.kind === 'inline') {
      const size = Math.floor((resolved.data.length * 3) / 4);
      if (size > budget) {
        skipped += 1;
        continue;
      }
      budget -= size;
      parts.push({
        type: 'text',
        text: `<attachment type="image" name="${escapeXmlAttr(name)}"${scaledFromAttribute(resolved)} />`,
      });
      parts.push({
        type: 'image',
        data: resolved.data,
        mimeType: resolved.mimeType,
      });
      continue;
    }
    if (resolved.reason === 'fetch_failed' || resolved.reason === 'not_image') {
      // The reference does not lead to a readable image, which the shared
      // attachment notes do not cover; say so rather than leave the name bare.
      parts.push({
        type: 'text',
        text: `<attachment type="image" name="${escapeXmlAttr(name)}">\nomitted from vision (${resolved.reason === 'fetch_failed' ? 'the image could not be read, it may have been deleted' : 'the reference is not an image'}). Its path is in the quotation above.\n</attachment>`,
      });
      continue;
    }
    // Too large or a type vision models reject: say so, as any turn image does.
    parts.push(
      ...(await buildAttachmentParts(
        [
          {
            type: 'image',
            source: 'selection',
            url: image.url,
            label: `${name}: quoted image`,
          },
        ],
        canvasId,
      )),
    );
  }
  if (skipped > 0) {
    parts.push({
      type: 'text',
      text: `<attachment type="image" name="more quoted images">\n${skipped} more quoted ${skipped === 1 ? 'image was' : 'images were'} not attached (the quoted images of one turn are limited to ${MAX_QUOTED_IMAGE_BYTES / (1024 * 1024)} MB in total). Their paths are in the quotes above; \`read\` them if needed.\n</attachment>`,
    });
  }
  return parts;
}

/** The line naming a comment's quoted images in its block, or none. */
export function quotedImagesLine(numbers: readonly number[]): string | null {
  if (numbers.length === 0) return null;
  return `<quoted_images>${escapeXmlText(numbers.map(quotedImageName).join(', '))}</quoted_images>`;
}
