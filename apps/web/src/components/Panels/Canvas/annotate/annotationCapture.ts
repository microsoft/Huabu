// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { uploadImage } from '@/api/artifact';

import {
  QUOTED_BLOCK_SEPARATOR,
  blocksTouching,
  containedImageBox,
  isClickSized,
  regionInImage,
  type Box,
} from './annotationGeometry';

import type { ImageRegion, QuotedComment } from '@huabu/shared';

type Quote = Omit<QuotedComment, 'comment'>;

/** What one annotate gesture pointed at, ready for the comment form. */
export interface AnnotationCapture {
  nodeId: string;
  quote: Quote;
  /** Screen point the form opens at. */
  position: { x: number; y: number };
  /** Produces evidence that is only worth making once the user confirms. */
  prepareQuote?: () => Promise<Quote | null>;
}

export type AnnotationOutcome =
  | { kind: 'captured'; capture: AnnotationCapture }
  /** The Note shows only its title at this zoom. */
  | { kind: 'zoom-in' }
  | { kind: 'unavailable' };

/** Neighbouring text kept on each side of a quoted passage. */
const CONTEXT_CHARS = 80;
/** Longest edge of the outlined image sent with a region comment. */
const OVERLAY_MAX_EDGE = 1568;
/** Longest edge of a region crop; larger regions are scaled down. */
const CROP_MAX_EDGE = 2048;

const boxOf = (element: Element): Box => {
  const rect = element.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  };
};

/**
 * The blocks of a Note card a person can point at: paragraphs, headings and
 * code blocks, and inside lists and tables each item and each row. Null while
 * the card does not show its document.
 */
export function noteBlockElements(nodeElement: Element): HTMLElement[] | null {
  if (
    nodeElement
      .querySelector('[data-node-surface]')
      ?.getAttribute('data-lod') === 'minimal'
  ) {
    return null;
  }
  const root = nodeElement.querySelector(
    '[data-note-content-host] .ProseMirror',
  );
  if (!root) return null;
  const blocks: HTMLElement[] = [];
  for (const child of root.children) {
    if (!(child instanceof HTMLElement)) continue;
    const parts = child.matches('ul, ol')
      ? [...child.children]
      : child.querySelector('tr')
        ? [...child.querySelectorAll('tr')]
        : [child];
    for (const part of parts) {
      if (part instanceof HTMLElement && part.offsetHeight > 0) {
        blocks.push(part);
      }
    }
  }
  return blocks;
}

export const noteBlockText = (block: HTMLElement): string =>
  (block.innerText || block.textContent || '').trim();

export function captureNoteAnnotation(args: {
  canvasId: string;
  nodeId: string;
  nodeElement: Element;
  /** The Note's stored Markdown, which the card renders. */
  content: string;
  area: Box;
}): AnnotationOutcome {
  const blocks = noteBlockElements(args.nodeElement);
  if (!blocks) return { kind: 'zoom-in' };
  const viewport = args.nodeElement.querySelector(
    '[data-note-content-viewport]',
  );
  if (!viewport) return { kind: 'unavailable' };
  const picked = blocksTouching(
    blocks.map(boxOf),
    args.area,
    boxOf(viewport),
  ).filter((index) => noteBlockText(blocks[index]));
  if (picked.length === 0) return { kind: 'unavailable' };
  const first = picked[0];
  const last = picked[picked.length - 1];
  const lastBox = boxOf(blocks[last]);
  return {
    kind: 'captured',
    capture: {
      nodeId: args.nodeId,
      position: { x: boxOf(blocks[first]).left, y: lastBox.bottom },
      quote: {
        quote: picked
          .map((index) => noteBlockText(blocks[index]))
          .join(QUOTED_BLOCK_SEPARATOR),
        contextBefore:
          first > 0
            ? noteBlockText(blocks[first - 1]).slice(-CONTEXT_CHARS)
            : '',
        contextAfter:
          last + 1 < blocks.length
            ? noteBlockText(blocks[last + 1]).slice(0, CONTEXT_CHARS)
            : '',
        source: {
          kind: 'note',
          canvasId: args.canvasId,
          nodeId: args.nodeId,
          snapshotRevision: nodeRevisionOf({ content: args.content }),
        },
      },
    },
  };
}

const toPng = (canvas: HTMLCanvasElement) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));

/**
 * Draws the two visuals of a region comment from the displayed bitmap: the
 * image with the region outlined, and the region cropped. Null when the
 * browser refuses to read the bitmap back.
 */
export async function renderRegionVisuals(
  image: HTMLImageElement,
  region: ImageRegion,
): Promise<{ overlay: Blob; crop: Blob } | null> {
  try {
    const { naturalWidth, naturalHeight } = image;
    const overlayScale = Math.min(
      1,
      OVERLAY_MAX_EDGE / Math.max(naturalWidth, naturalHeight),
    );
    const overlay = document.createElement('canvas');
    overlay.width = Math.max(1, Math.round(naturalWidth * overlayScale));
    overlay.height = Math.max(1, Math.round(naturalHeight * overlayScale));
    const overlayContext = overlay.getContext('2d');
    if (!overlayContext) return null;
    overlayContext.drawImage(image, 0, 0, overlay.width, overlay.height);
    const line = Math.max(3, Math.max(overlay.width, overlay.height) / 300);
    const outline = [
      region.x * overlay.width,
      region.y * overlay.height,
      region.width * overlay.width,
      region.height * overlay.height,
    ] as const;
    // A light halo keeps the outline legible on both dark and light images.
    overlayContext.lineJoin = 'round';
    overlayContext.strokeStyle = '#ffffff';
    overlayContext.lineWidth = line * 2;
    overlayContext.strokeRect(...outline);
    overlayContext.strokeStyle = '#e5484d';
    overlayContext.lineWidth = line;
    overlayContext.strokeRect(...outline);

    const sourceWidth = Math.max(1, Math.round(region.width * naturalWidth));
    const sourceHeight = Math.max(1, Math.round(region.height * naturalHeight));
    const cropScale = Math.min(
      1,
      CROP_MAX_EDGE / Math.max(sourceWidth, sourceHeight),
    );
    const crop = document.createElement('canvas');
    crop.width = Math.max(1, Math.round(sourceWidth * cropScale));
    crop.height = Math.max(1, Math.round(sourceHeight * cropScale));
    const cropContext = crop.getContext('2d');
    if (!cropContext) return null;
    cropContext.drawImage(
      image,
      Math.round(region.x * naturalWidth),
      Math.round(region.y * naturalHeight),
      sourceWidth,
      sourceHeight,
      0,
      0,
      crop.width,
      crop.height,
    );
    const [overlayBlob, cropBlob] = await Promise.all([
      toPng(overlay),
      toPng(crop),
    ]);
    return overlayBlob && cropBlob
      ? { overlay: overlayBlob, crop: cropBlob }
      : null;
  } catch {
    // A cross-origin bitmap taints the canvas; the comment still carries the
    // region's coordinates and the image itself.
    return null;
  }
}

/** A separate element for the bitmap at `url`, or null if it cannot load. */
function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

export function captureImageAnnotation(args: {
  canvasId: string;
  nodeId: string;
  nodeElement: Element;
  label: string;
  src: string;
  area: Box;
}): AnnotationOutcome {
  const image = args.nodeElement.querySelector('img');
  if (!image) return { kind: 'unavailable' };
  const painted = containedImageBox(boxOf(image), {
    width: image.naturalWidth,
    height: image.naturalHeight,
  });
  if (!painted) return { kind: 'unavailable' };
  const click = isClickSized(args.area);
  const region = click ? undefined : regionInImage(painted, args.area);
  // A drag that stays in the letterboxing points at nothing; only a click
  // means the whole image.
  if (!click && !region) return { kind: 'unavailable' };
  // The node reuses its <img> when the Image is replaced, so the bitmap the
  // region refers to is loaded again from the address captured now.
  const capturedUrl = image.currentSrc || image.src;
  const base = {
    kind: 'image' as const,
    canvasId: args.canvasId,
    nodeId: args.nodeId,
    src: args.src,
  };
  const quote = (source: Quote['source']): Quote => ({
    quote: args.label,
    contextBefore: '',
    contextAfter: '',
    source,
  });
  if (!region) {
    return {
      kind: 'captured',
      capture: {
        nodeId: args.nodeId,
        position: { x: painted.left, y: painted.bottom },
        quote: quote(base),
      },
    };
  }
  const width = painted.right - painted.left;
  const height = painted.bottom - painted.top;
  return {
    kind: 'captured',
    capture: {
      nodeId: args.nodeId,
      position: {
        x: painted.left + region.x * width,
        y: painted.top + (region.y + region.height) * height,
      },
      quote: quote({ ...base, region }),
      prepareQuote: async () => {
        const frozen = await loadImage(capturedUrl);
        const visuals = frozen
          ? await renderRegionVisuals(frozen, region)
          : null;
        if (!visuals) return quote({ ...base, region });
        const upload = (blob: Blob, name: string) =>
          uploadImage(
            new File([blob], name, { type: 'image/png' }),
            args.canvasId,
          );
        const [overlay, crop] = await Promise.all([
          upload(visuals.overlay, 'annotation-outline.png'),
          upload(visuals.crop, 'annotation-crop.png'),
        ]);
        return quote({ ...base, region, overlay, crop });
      },
    },
  };
}
