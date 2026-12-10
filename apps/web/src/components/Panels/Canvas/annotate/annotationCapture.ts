// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parseArtifactRef } from '@huabu/shared';
import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { milkdownInstanceIn } from '@/components/Milkdown/instanceRegistry';

import {
  QUOTED_BLOCK_SEPARATOR,
  blocksTouching,
  containedImageBox,
  intersection,
  isClickSized,
  regionInImage,
  type Box,
} from './annotationGeometry';

import type { QuotedComment } from '@huabu/shared';

type Quote = Omit<QuotedComment, 'comment'>;

/** What one annotate gesture pointed at, ready for the comment form. */
export interface AnnotationCapture {
  nodeId: string;
  quote: Quote;
  /** Screen point the form opens at. */
  position: { x: number; y: number };
}

export type AnnotationOutcome =
  | { kind: 'captured'; capture: AnnotationCapture }
  /** The Note shows only its title at this zoom. */
  | { kind: 'zoom-in' }
  | { kind: 'unavailable' };

/** Neighbouring text kept on each side of a quoted passage. */
const CONTEXT_CHARS = 80;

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

/**
 * The picture embedded in a Note's document that a rectangle covers most of,
 * with the address it was written with, or null. Only the part of a picture
 * inside `visible` counts.
 */
export function noteImageUnder(
  nodeElement: Element,
  area: Box,
  visible: Box,
  canvasId: string,
): { image: HTMLImageElement; src: string } | null {
  let best: { image: HTMLImageElement; src: string; covered: number } | null =
    null;
  for (const image of nodeElement.querySelectorAll<HTMLImageElement>(
    '[data-note-content-host] .ProseMirror img[src]',
  )) {
    const ref = parseArtifactRef(image.getAttribute('src'));
    if (!ref) continue;
    const shown = intersection(boxOf(image), visible);
    const covered = shown ? intersection(shown, area) : null;
    if (!covered) continue;
    const size =
      (covered.right - covered.left) * (covered.bottom - covered.top);
    if (best && best.covered >= size) continue;
    const src =
      ref.canvasId === null || ref.canvasId === canvasId
        ? ref.key
        : (image.getAttribute('src') ?? '');
    if (src.length <= 512) best = { image, src, covered: size };
  }
  return best ? { image: best.image, src: best.src } : null;
}

/**
 * Whether a screen point is on a line of text in a Note's document: inside a
 * box some run of text is drawn in, not merely near one. The blank beside a
 * picture and the gap between paragraphs are not text.
 */
export function noteTextAt(
  nodeElement: Element,
  point: { x: number; y: number },
): boolean {
  const viewport = nodeElement.querySelector('[data-note-content-viewport]');
  const blocks = noteBlockElements(nodeElement);
  if (!viewport || !blocks) return false;
  const inside = (box: Box) =>
    point.x >= box.left &&
    point.x <= box.right &&
    point.y >= box.top &&
    point.y <= box.bottom;
  if (!inside(boxOf(viewport))) return false;
  const block = blocks.find((candidate) => inside(boxOf(candidate)));
  if (!block) return false;
  const walker = block.ownerDocument.createTreeWalker(
    block,
    NodeFilter.SHOW_TEXT,
  );
  const range = block.ownerDocument.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (inside(rect)) return true;
  }
  return false;
}

/** A screen point moved to the nearest place inside a box. */
const clampInto = (point: { x: number; y: number }, box: Box) => ({
  x: Math.min(Math.max(point.x, box.left + 1), box.right - 1),
  y: Math.min(Math.max(point.y, box.top + 1), box.bottom - 1),
});

/**
 * The boxes of the passage between two points of a Note's document, for
 * showing it while it is dragged over. Empty when the Note's editor is not
 * mounted or the points are one place.
 */
export function noteTextRects(
  nodeElement: Element,
  start: { x: number; y: number },
  end: { x: number; y: number },
): Box[] {
  const viewport = nodeElement.querySelector('[data-note-content-viewport]');
  const editor = milkdownInstanceIn(nodeElement);
  if (!viewport || !editor) return [];
  const visible = boxOf(viewport);
  return editor
    .getRangeRectsAtPoints(start, clampInto(end, visible))
    .flatMap((rect) => intersection(rect, visible) ?? []);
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
  /**
   * Where the gesture ended. A gesture that begins on text quotes the
   * passage from there to here, as a selection of it would.
   */
  end?: { x: number; y: number };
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
  if (args.start && args.end && noteTextAt(args.nodeElement, args.start)) {
    // The Note's own editor quotes the passage, so it reads exactly as it
    // would had it been selected in the expanded Note: text as written,
    // pictures inside it kept, the same context on either side.
    const visible = boxOf(viewport);
    const passage = milkdownInstanceIn(args.nodeElement)?.getTextRangeAtPoints(
      args.start,
      clampInto(args.end, visible),
    );
    if (!passage) return { kind: 'unavailable' };
    const shown = passage.rects.flatMap(
      (rect) => intersection(rect, visible) ?? [],
    );
    const last = shown[shown.length - 1];
    return {
      kind: 'captured',
      capture: {
        nodeId: args.nodeId,
        position: last
          ? {
              x: Math.min(...shown.map((rect) => rect.left)),
              y: Math.max(...shown.map((rect) => rect.bottom)),
            }
          : { x: args.start.x, y: args.start.y },
        quote: {
          quote: passage.text,
          contextBefore: passage.contextBefore,
          contextAfter: passage.contextAfter,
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
  const picked = blocksTouching(
    blocks.map(boxOf),
    args.area,
    boxOf(viewport),
  ).filter((index) => noteBlockText(blocks[index]));
  if (picked.length === 0) {
    // A rectangle that starts beside a picture, on the blank part of its
    // line, still points at the picture it covers.
    const covered = noteImageUnder(
      args.nodeElement,
      args.area,
      boxOf(viewport),
      args.canvasId,
    );
    if (!covered) return { kind: 'unavailable' };
    return captureImageAnnotation({
      canvasId: args.canvasId,
      nodeId: args.nodeId,
      nodeElement: args.nodeElement,
      label: covered.image.alt.trim() || args.label?.trim() || 'Image',
      src: covered.src,
      area: args.area,
      image: covered.image,
      visible: boxOf(viewport),
    });
  }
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
    },
  };
}
