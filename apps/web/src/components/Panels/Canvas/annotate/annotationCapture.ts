// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parseArtifactRef } from '@huabu/shared';
import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { uploadImage } from '@/api/artifact';

import {
  QUOTED_BLOCK_SEPARATOR,
  blocksTouching,
  containedImageBox,
  intersection,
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

/**
 * The picture embedded in a Note's document that a screen point is on, with
 * the address it was written with, or null. Only the part of a picture inside
 * `visible` counts, so one scrolled out of its Note cannot be picked.
 */
export function noteImageAt(
  nodeElement: Element,
  point: { x: number; y: number },
  visible: Box,
  canvasId: string,
): { image: HTMLImageElement; src: string } | null {
  const inside = (box: Box) =>
    point.x >= box.left &&
    point.x <= box.right &&
    point.y >= box.top &&
    point.y <= box.bottom;
  if (!inside(visible)) return null;
  for (const image of nodeElement.querySelectorAll<HTMLImageElement>(
    '[data-note-content-host] .ProseMirror img[src]',
  )) {
    // The editor shows the artifact at its address in the Space; the comment
    // names the bitmap by its key where it belongs to the Note's own Space.
    const ref = parseArtifactRef(image.getAttribute('src'));
    if (!ref || !inside(boxOf(image))) continue;
    const src =
      ref.canvasId === null || ref.canvasId === canvasId
        ? ref.key
        : (image.getAttribute('src') ?? '');
    if (src.length <= 512) return { image, src };
  }
  return null;
}

export function captureNoteAnnotation(args: {
  canvasId: string;
  nodeId: string;
  nodeElement: Element;
  /** The Note's title, which names a picture that has no caption. */
  label?: string;
  /** The Note's stored Markdown, which the card renders. */
  content: string;
  area: Box;
  /** Where the gesture began; a rectangle that begins on a picture is about it. */
  start?: { x: number; y: number };
}): AnnotationOutcome {
  const blocks = noteBlockElements(args.nodeElement);
  if (!blocks) return { kind: 'zoom-in' };
  const viewport = args.nodeElement.querySelector(
    '[data-note-content-viewport]',
  );
  if (!viewport) return { kind: 'unavailable' };
  const picture = args.start
    ? noteImageAt(args.nodeElement, args.start, boxOf(viewport), args.canvasId)
    : null;
  if (picture) {
    return captureImageAnnotation({
      canvasId: args.canvasId,
      nodeId: args.nodeId,
      nodeElement: args.nodeElement,
      label: picture.image.alt.trim() || args.label?.trim() || 'Image',
      src: picture.src,
      area: args.area,
      image: picture.image,
      visible: boxOf(viewport),
    });
  }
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
 * Crops the commented region out of the displayed bitmap at source
 * resolution, scaled down when large. Null when the browser refuses to read
 * the bitmap back. The image with every region of a turn outlined and
 * numbered is rendered on the server when the turn is sent.
 */
export async function renderRegionCrop(
  image: HTMLImageElement,
  region: ImageRegion,
): Promise<Blob | null> {
  try {
    const { naturalWidth, naturalHeight } = image;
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
    return await toPng(crop);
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
  /** The bitmap to point at, when it is not the node's own, e.g. one in a Note. */
  image?: HTMLImageElement;
  /** The part of the screen that is shown; a region is measured inside it. */
  visible?: Box;
}): AnnotationOutcome {
  const image = args.image ?? args.nodeElement.querySelector('img');
  if (!image) return { kind: 'unavailable' };
  const painted = containedImageBox(boxOf(image), {
    width: image.naturalWidth,
    height: image.naturalHeight,
  });
  if (!painted) return { kind: 'unavailable' };
  const click = isClickSized(args.area);
  // A rectangle dragged past the edge of what is shown covers only what is.
  const area = args.visible ? intersection(args.visible, args.area) : args.area;
  if (!area) return { kind: 'unavailable' };
  const region = click ? undefined : regionInImage(painted, area);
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
        const blob = frozen ? await renderRegionCrop(frozen, region) : null;
        if (!blob) return quote({ ...base, region });
        const crop = await uploadImage(
          new File([blob], 'annotation-crop.png', { type: 'image/png' }),
          args.canvasId,
        );
        return quote({ ...base, region, crop });
      },
    },
  };
}
