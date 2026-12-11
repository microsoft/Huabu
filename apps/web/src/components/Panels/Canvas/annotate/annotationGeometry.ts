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

/** Neighbouring text captured with a quotation, to tell equal blocks apart. */
export interface QuoteContext {
  before: string;
  after: string;
}

/** Where a quotation lies among blocks. */
export interface QuotedRun {
  /** The first and last block holding some of it. */
  start: number;
  end: number;
  /**
   * Where it begins in the first block's text and ends in the last one's,
   * both with white space collapsed.
   */
  from: number;
  to: number;
  /** It is the whole of its blocks. */
  whole: boolean;
}

/** How many characters two texts share at their ends. */
function sharedSuffixLength(a: string, b: string): number {
  let length = 0;
  while (
    length < a.length &&
    length < b.length &&
    a[a.length - 1 - length] === b[b.length - 1 - length]
  )
    length += 1;
  return length;
}

/** How many characters two texts share at their starts. */
function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length])
    length += 1;
  return length;
}

/**
 * Where a quotation lies among blocks. It is looked for in the text of all
 * of them joined, so it may be whole blocks, begin or end partway through
 * one, or reach over blocks the quotation writes apart differently (the
 * cells of table rows). When the same text occurs more than once, the
 * occurrence whose surroundings agree most with `context` wins: the text
 * before it against the end of `context.before`, the text after it against
 * the start of `context.after`, since context can begin inside the block,
 * reach across several, and be cut short at either end. Failing that, one
 * that is whole blocks, then the first. Whitespace differences are ignored.
 * Null when the quotation is no longer in the blocks.
 */
export function findQuotedBlocks(
  blockTexts: readonly string[],
  quote: string,
  context?: QuoteContext,
): QuotedRun | null {
  const target = collapse(quote);
  if (!target) return null;
  let flat = '';
  const placed: { index: number; at: number; length: number }[] = [];
  blockTexts.forEach((raw, index) => {
    const text = collapse(raw);
    if (!text) return;
    if (flat) flat += ' ';
    placed.push({ index, at: flat.length, length: text.length });
    flat += text;
  });
  const before = collapse(context?.before ?? '');
  const after = collapse(context?.after ?? '');
  let best: QuotedRun | null = null;
  let bestScore = -1;
  for (
    let at = flat.indexOf(target);
    at >= 0;
    at = flat.indexOf(target, at + 1)
  ) {
    const close = at + target.length;
    // The quotation neither begins nor ends on white space, so both ends
    // are inside a block.
    const first = placed.filter((block) => block.at <= at).at(-1);
    const last = placed.filter((block) => block.at < close).at(-1);
    if (!first || !last) continue;
    const from = at - first.at;
    const to = close - last.at;
    const whole = from === 0 && to === last.length;
    let score = whole ? 0.5 : 0;
    if (context) {
      const head = flat.slice(0, at).trimEnd();
      const tail = flat.slice(close).trimStart();
      score +=
        sharedSuffixLength(head, before) + sharedPrefixLength(tail, after);
      // Context that is all there is on a side says how near the document's
      // edge the quotation is.
      if (head === before) score += 1;
      if (tail === after) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = { start: first.index, end: last.index, from, to, whole };
    }
  }
  return best;
}
