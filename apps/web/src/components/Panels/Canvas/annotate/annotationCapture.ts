// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parseArtifactRef } from '@huabu/shared';
import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { milkdownInstanceIn } from '@/components/Milkdown/instanceRegistry';

import {
  blocksTouching,
  containedImageBox,
  intersection,
  isClickSized,
  regionInImage,
  sharedSuffixLength,
  type Box,
} from './annotationGeometry';

import type { PassageStart } from '@/components/Milkdown/createMilkdown';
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

/** How far past the end of a line a press still counts as on it. */
const TEXT_SLOP_PX = 4;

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
  // A picture set among the words of a line is a picture, not text.
  for (const image of block.querySelectorAll('img'))
    if (inside(boxOf(image))) return false;
  // The line of the block nearest the point, top to bottom: the leading
  // between two lines belongs to the nearer one, so a press there is still
  // on the paragraph's text. The point must then be within that line's
  // length, which leaves the blank after a short last line out.
  const walker = block.ownerDocument.createTreeWalker(
    block,
    NodeFilter.SHOW_TEXT,
  );
  const range = block.ownerDocument.createRange();
  let nearest: { distance: number; rect: DOMRect }[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      const distance =
        point.y < rect.top
          ? rect.top - point.y
          : point.y > rect.bottom
            ? point.y - rect.bottom
            : 0;
      if (!nearest.length || distance < nearest[0].distance)
        nearest = [{ distance, rect }];
      else if (distance === nearest[0].distance)
        nearest.push({ distance, rect });
    }
  }
  return nearest.some(
    ({ rect }) =>
      point.x >= rect.left - TEXT_SLOP_PX &&
      point.x <= rect.right + TEXT_SLOP_PX,
  );
}

/**
 * The boxes a quoted passage is drawn in, when it is part of the blocks it
 * lies in: the tail of the first, the head of the last and all of those
 * between. Null when the quotation is whole blocks, which are marked as
 * blocks, or when its text cannot be found in them.
 */
export function notePassageRects(
  blocks: readonly HTMLElement[],
  run: { start: number; end: number },
  quote: string,
  contextBefore: string,
): DOMRect[] | null {
  const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();
  const lying = blocks
    .slice(run.start, run.end + 1)
    .filter((block) => noteBlockText(block));
  const segments = quote
    .split(/\n{2,}/)
    .map(collapse)
    .filter(Boolean);
  if (!lying.length || !segments.length) return null;
  if (
    collapse(lying.map(noteBlockText).join(' ')) ===
    collapse(segments.join(' '))
  )
    return null;
  const rects: DOMRect[] = [];
  for (const [index, block] of lying.entries()) {
    const single = lying.length === 1;
    // One block holds the whole passage; otherwise the first holds its
    // start, the last its end, and those between are quoted whole.
    const segment = single
      ? segments.join(' ')
      : index === 0
        ? segments[0]
        : index === lying.length - 1
          ? segments[segments.length - 1]
          : null;
    const range = block.ownerDocument.createRange();
    if (segment === null) range.selectNodeContents(block);
    else {
      const found = rangeOfText(
        block,
        segment,
        single ? 'any' : index === 0 ? 'end' : 'start',
        single ? collapse(contextBefore) : '',
      );
      if (!found) return null;
      range.setStart(found.start.node, found.start.offset);
      range.setEnd(found.end.node, found.end.offset);
    }
    rects.push(...range.getClientRects());
  }
  return rects.length ? rects : null;
}

/**
 * Where a stretch of text lies in a block's text nodes, ignoring differences
 * of white space: anywhere, at the block's end or at its start. Among equal
 * stretches the one that follows `before` wins.
 */
function rangeOfText(
  block: HTMLElement,
  target: string,
  where: 'any' | 'start' | 'end',
  before: string,
) {
  // The block's text with white space collapsed, and where each character
  // of it came from.
  let flat = '';
  const places: { node: Node; offset: number }[] = [];
  const walker = block.ownerDocument.createTreeWalker(
    block,
    NodeFilter.SHOW_TEXT,
  );
  // Text in different paragraphs or cells of the block is apart, as it is
  // in a quotation, though no white space lies between them in the markup.
  const paragraphOf = (node: Node) => {
    let element = node.parentElement;
    while (
      element &&
      element !== block &&
      getComputedStyle(element).display.startsWith('inline')
    )
      element = element.parentElement;
    return element;
  };
  let paragraph: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? '';
    const within = paragraphOf(node);
    if (paragraph && within !== paragraph && flat && !flat.endsWith(' ')) {
      flat += ' ';
      places.push({ node, offset: 0 });
    }
    paragraph = within;
    for (let offset = 0; offset < text.length; offset += 1) {
      const space = /\s/.test(text[offset]);
      if (space && (flat === '' || flat.endsWith(' '))) continue;
      flat += space ? ' ' : text[offset];
      places.push({ node, offset });
    }
  }
  const trimmed = flat.trimEnd();
  let at = -1;
  if (where === 'start') at = trimmed.startsWith(target) ? 0 : -1;
  else if (where === 'end')
    at = trimmed.endsWith(target) ? trimmed.length - target.length : -1;
  else {
    // Among equal stretches, the one whose preceding text agrees longest
    // with the context: the context may begin in an earlier block, so only
    // its end can be expected to match.
    let best = -1;
    for (
      let next = trimmed.indexOf(target);
      next >= 0;
      next = trimmed.indexOf(target, next + 1)
    ) {
      const agreed = sharedSuffixLength(
        trimmed.slice(0, next).trimEnd(),
        before.trimEnd(),
      );
      if (agreed > best) {
        best = agreed;
        at = next;
      }
    }
  }
  const first = places[at];
  const last = places[at + target.length - 1];
  if (at < 0 || !first || !last) return null;
  return { start: first, end: { node: last.node, offset: last.offset + 1 } };
}

/**
 * Where a passage begun at a screen point of a Note's document starts: the
 * document position under the point, which stays on its character if the
 * Note scrolls while the passage is dragged out, or the point itself when
 * the Note's editor cannot say.
 */
export function notePassageStart(
  nodeElement: Element,
  point: { x: number; y: number },
): PassageStart {
  return milkdownInstanceIn(nodeElement)?.getDocumentPositionAt(point) ?? point;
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
  start: PassageStart,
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
   * Given when the gesture began on text ({@link noteTextAt}): it then
   * quotes the passage from where it began to where it ended, as a selection
   * of it would.
   */
  passage?: { start: PassageStart; end: { x: number; y: number } };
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
  if (args.passage) {
    // The Note's own editor quotes the passage, so it reads exactly as it
    // would had it been selected in the expanded Note: text as written,
    // pictures inside it kept, the same context on either side.
    const visible = boxOf(viewport);
    const passage = milkdownInstanceIn(args.nodeElement)?.getTextRangeAtPoints(
      args.passage.start,
      clampInto(args.passage.end, visible),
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
          : { x: args.passage.end.x, y: args.passage.end.y },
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
  const touched = blocksTouching(blocks.map(boxOf), args.area, boxOf(viewport));
  if (!touched.some((index) => noteBlockText(blocks[index]))) {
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
  // The blocks touched, from the first to the last, quoted by the Note's own
  // editor like any passage: a picture among them, or at either end, is part
  // of what was pointed at and is quoted with the text.
  const first = touched[0];
  const last = touched[touched.length - 1];
  const passage = milkdownInstanceIn(args.nodeElement)?.getTextRangeOfElements(
    blocks[first],
    blocks[last],
  );
  if (!passage) return { kind: 'unavailable' };
  return {
    kind: 'captured',
    capture: {
      nodeId: args.nodeId,
      position: { x: boxOf(blocks[first]).left, y: boxOf(blocks[last]).bottom },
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
