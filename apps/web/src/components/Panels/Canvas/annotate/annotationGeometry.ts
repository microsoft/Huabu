// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ImageRegion } from '@huabu/shared';

/** An axis-aligned rectangle in one coordinate space; edges, not sizes. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A drag shorter than this on either axis is a click, in screen px. */
export const ANNOTATION_CLICK_SLOP_PX = 6;

export function boxBetween(
  a: { x: number; y: number },
  b: { x: number; y: number },
): Box {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    bottom: Math.max(a.y, b.y),
  };
}

export function isClickSized(box: Box): boolean {
  return (
    box.right - box.left < ANNOTATION_CLICK_SLOP_PX ||
    box.bottom - box.top < ANNOTATION_CLICK_SLOP_PX
  );
}

export function intersection(a: Box, b: Box): Box | null {
  const box = {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
  return box.right > box.left && box.bottom > box.top ? box : null;
}

/**
 * Where an `object-fit: contain` bitmap is painted inside its element box.
 * Null when the natural size is unknown, i.e. the image has not decoded.
 */
export function containedImageBox(
  element: Box,
  natural: { width: number; height: number },
): Box | null {
  const width = element.right - element.left;
  const height = element.bottom - element.top;
  if (
    !(natural.width > 0) ||
    !(natural.height > 0) ||
    !(width > 0) ||
    !(height > 0)
  ) {
    return null;
  }
  const scale = Math.min(width / natural.width, height / natural.height);
  const paintedWidth = natural.width * scale;
  const paintedHeight = natural.height * scale;
  const left = element.left + (width - paintedWidth) / 2;
  const top = element.top + (height - paintedHeight) / 2;
  return {
    left,
    top,
    right: left + paintedWidth,
    bottom: top + paintedHeight,
  };
}

/**
 * The part of `area` that lies on the painted image, as fractions of the
 * image. Null when the area misses the image.
 */
export function regionInImage(painted: Box, area: Box): ImageRegion | null {
  const clipped = intersection(painted, area);
  if (!clipped) return null;
  const width = painted.right - painted.left;
  const height = painted.bottom - painted.top;
  return {
    x: (clipped.left - painted.left) / width,
    y: (clipped.top - painted.top) / height,
    width: (clipped.right - clipped.left) / width,
    height: (clipped.bottom - clipped.top) / height,
  };
}

/**
 * Indices of the blocks an area touches. Only the part of a block inside
 * `visible` counts, so a block scrolled out of its Note cannot be picked.
 */
export function blocksTouching(
  blocks: readonly Box[],
  area: Box,
  visible: Box,
): number[] {
  const hits: number[] = [];
  for (const [index, block] of blocks.entries()) {
    const shown = intersection(block, visible);
    if (shown && intersection(shown, area)) hits.push(index);
  }
  if (hits.length === 0) return hits;
  // A rectangle refers to one continuous passage, including a block it
  // skipped because that block happened to be narrower than the others.
  const first = hits[0];
  const last = hits[hits.length - 1];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Separator between the blocks of one quotation. */
export const QUOTED_BLOCK_SEPARATOR = '\n\n';

/** Neighbouring text captured with a quotation, to tell equal blocks apart. */
export interface QuoteContext {
  before: string;
  after: string;
}

type BlockRun = { start: number; end: number };

/**
 * The run of blocks a quotation refers to. Candidates are the consecutive
 * blocks whose text is the quotation; a quotation that starts or ends partway
 * through a block (its blocks are joined by {@link QUOTED_BLOCK_SEPARATOR});
 * and failing both, a block containing it. When the same text occurs more than
 * once, the run whose neighbours match `context` wins, otherwise the first.
 * Whitespace differences are ignored. Null when the quotation is no longer in
 * the blocks.
 */
export function findQuotedBlocks(
  blockTexts: readonly string[],
  quote: string,
  context?: QuoteContext,
): BlockRun | null {
  const target = collapse(quote);
  if (!target) return null;
  const texts = blockTexts.map(collapse);
  const exact: BlockRun[] = [];
  for (let start = 0; start < texts.length; start += 1) {
    if (!texts[start] || !target.startsWith(texts[start])) continue;
    let joined = texts[start];
    for (let end = start; ; ) {
      if (joined === target) {
        exact.push({ start, end });
        break;
      }
      end += 1;
      if (end >= texts.length) break;
      if (!texts[end]) continue;
      joined = `${joined} ${texts[end]}`;
      if (!target.startsWith(joined)) break;
    }
  }
  if (exact.length) return pickByContext(texts, exact, context);

  const segments = quote
    .split(/\n{2,}/)
    .map(collapse)
    .filter(Boolean);
  const spans: BlockRun[] = [];
  if (segments.length > 1) {
    for (let start = 0; start < texts.length; start += 1) {
      if (!texts[start].endsWith(segments[0])) continue;
      let end = start;
      let ok = true;
      for (let k = 1; k < segments.length && ok; k += 1) {
        end += 1;
        while (end < texts.length && !texts[end]) end += 1;
        const text = texts[end];
        ok =
          text !== undefined &&
          (k === segments.length - 1
            ? text.startsWith(segments[k])
            : text === segments[k]);
      }
      if (ok) spans.push({ start, end });
    }
  }
  if (spans.length) return pickByContext(texts, spans, context);

  const containing = texts.flatMap((text, index) =>
    text.includes(target) ? [{ start: index, end: index }] : [],
  );
  return containing.length ? pickByContext(texts, containing, context) : null;
}

function pickByContext(
  texts: readonly string[],
  runs: readonly BlockRun[],
  context?: QuoteContext,
): BlockRun {
  if (!context || runs.length === 1) return runs[0];
  const before = collapse(context.before);
  const after = collapse(context.after);
  const score = ({ start, end }: BlockRun) => {
    let value = 0;
    if (before) {
      const previous = texts.slice(0, start).filter(Boolean).at(-1) ?? '';
      if (previous.endsWith(before)) value += 1;
    }
    if (after) {
      const next = texts.slice(end + 1).find(Boolean) ?? '';
      if (next.startsWith(after)) value += 1;
    }
    return value;
  };
  let best = runs[0];
  let bestScore = score(best);
  for (const run of runs.slice(1)) {
    const value = score(run);
    if (value > bestScore) {
      best = run;
      bestScore = value;
    }
  }
  return best;
}
