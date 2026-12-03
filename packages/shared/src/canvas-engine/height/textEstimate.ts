// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * @file The height a Text or Question node renders at, computed without a
 * renderer.
 *
 * Only a page knows the real box of these nodes: it lays the text out with
 * the browser's font. When no page measures a node, the headless engine has
 * nothing but a placeholder, and anything that reasons about where the node
 * ends is wrong by the whole height of the text. This estimate replaces the
 * placeholder until a page measures. It is a fallback: a measurement, once
 * it exists, always wins.
 *
 * It reproduces what the page does — the box formulas of the two node
 * types, and greedy line filling over the same break opportunities — with
 * advance widths measured from the default font instead of a live canvas.
 *
 * ## Fit
 *
 * Checked against heights the desktop app rendered on macOS (the fixture
 * beside the tests): at the default 24px, 96% of the samples get the exact
 * line count and the rest one line more; at other sizes 87% are exact. The
 * misses lean high on purpose: a box estimated too tall leaves a gap, one
 * estimated too short lets the node cover what is below it.
 *
 * Two things in it are fitted to those measurements rather than derived:
 * CJK advances are a full em at every size (canvas in headless Chromium
 * reports about 0.95 above 20px, the app does not), and Latin advances grow
 * by {@link latinTracking} away from 24px. A different operating system
 * renders with different fonts, so there the estimate is rougher.
 *
 * The box constants repeat the web renderer's (`nodeFontConfig.ts`); a test
 * in the web package fails when the two drift apart.
 */

import { NODE_SHELL_INSET } from './policy.js';
import { ASCII_ADVANCES, SYMBOL_ADVANCES } from './textGlyphAdvances.js';

import type { Node } from '@xyflow/react';

/** Box model of one renderer-sized node type, at its base font size. */
export interface TextBoxMetrics {
  /** Font size the paddings below are stated for, and the default size. */
  baseFontSize: number;
  /** Padding on each side, scaling with the font. */
  paddingX: number;
  paddingY: number;
  /** Unitless line height. */
  lineHeight: number;
  /** Added to the text box by the node shell. */
  shellHeight: number;
  /** Text laid out when the node has none. */
  placeholder: string;
}

export const TEXT_BOX_METRICS: TextBoxMetrics = {
  baseFontSize: 24,
  paddingX: 12,
  paddingY: 4.5,
  lineHeight: 1.5,
  shellHeight: NODE_SHELL_INSET,
  placeholder: 'Type...',
};

export const QUESTION_BOX_METRICS: TextBoxMetrics = {
  baseFontSize: 24,
  // Card padding plus half the avatar column; card padding plus half the
  // metadata row.
  paddingX: 16 + 18,
  paddingY: 16 + 20,
  lineHeight: 1.3,
  shellHeight: 0,
  placeholder: 'Ask a question…',
};

/** Characters of a Question's first message shown while it has no label. */
const QUESTION_PREVIEW_MAX_CHARS = 80;

type Weight = keyof typeof ASCII_ADVANCES;

// Line-start and line-end prohibitions, as the page's layout applies them.
const STICKS_TO_PREVIOUS = new Set([
  ...'，．！：；？、。・）〕〉》」』】〗〙〛ー々〻ゝゞヽヾ',
  ...'.,!?:;)]}%"”’»›…-',
]);
const STICKS_TO_NEXT = new Set([...'"([{“‘«‹（〔〈《「『【〖〘〚']);

const CJK_RE =
  /[\u2e80-\u2fdf\u3000-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]|[\u{20000}-\u{2fa1f}]/u;
const SPACE_RE = /^[ \t]$/;
const SCHEME_CHAR_RE = /[A-Za-z0-9+.-]/;
const LETTER_RE = /[A-Za-z]/;
/** Whitespace, CJK punctuation and fullwidth forms end a URL. */
const URL_END_RE = /[\s\u3000-\u303f\uff00-\uffef]/;
/** Punctuation that follows a URL in prose rather than belonging to it. */
const URL_TRAILING = new Set([...'.,;:!?)]}\'"']);

/**
 * The `[start, end)` spans of the URLs in `paragraph`: a scheme, `://`, and
 * what follows up to whitespace, less trailing punctuation.
 *
 * Found by scanning out from each `://`, in one pass. A single pattern for
 * "scheme then `://`" retries at every character of a long word that has no
 * `://`, which is quadratic in a text an Agent chose the length of.
 */
function urlSpans(paragraph: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const separator = paragraph.indexOf('://', from);
    if (separator < 0) return spans;
    let start = separator;
    while (start > from && SCHEME_CHAR_RE.test(paragraph[start - 1] ?? ''))
      start -= 1;
    // A scheme begins with a letter.
    while (start < separator && !LETTER_RE.test(paragraph[start] ?? ''))
      start += 1;
    let end = separator + 3;
    while (end < paragraph.length && !URL_END_RE.test(paragraph[end] ?? ''))
      end += 1;
    let trimmed = end;
    while (
      trimmed > separator + 3 &&
      URL_TRAILING.has(paragraph[trimmed - 1] ?? '')
    )
      trimmed -= 1;
    if (start < separator && trimmed > separator + 3)
      spans.push([start, trimmed]);
    from = end;
  }
}

/**
 * Extra advance of a Latin glyph at `fontSize`, in thousandths of an em.
 *
 * The system font spaces its letters differently by size, and not smoothly:
 * measured in the app, 32px is markedly wider than its neighbours. Sizes
 * between the measured ones take the wider neighbour.
 */
export function latinTracking(fontSize: number): number {
  if (Math.abs(fontSize - 24) < 0.5) return 0;
  if (fontSize < 24) return 30;
  if (fontSize >= 31 && fontSize <= 33) return 60;
  return fontSize < 46 ? 20 : 10;
}

/** Advance of one grapheme, in thousandths of an em. */
function advanceOf(
  grapheme: string,
  table: readonly number[],
  tracking: number,
  mono: boolean,
): number {
  const code = grapheme.codePointAt(0) ?? 0;
  if (code >= 32 && code < 127) {
    if (mono) return 602;
    const base = table[code - 32] ?? 600;
    if (code === 32) return base;
    // Digits take about half the tracking letters do.
    return base + (code >= 48 && code <= 57 ? tracking * 0.55 : tracking);
  }
  if (CJK_RE.test(grapheme)) return 1000;
  const symbol = SYMBOL_ADVANCES[grapheme];
  if (symbol !== undefined) return symbol + tracking;
  if (code >= 0x1f000) return 1000;
  if (code < 0x250) return 540 + tracking;
  return 800;
}

interface Box {
  /** Width in thousandths of an em; 0-width boxes do not occur. */
  width: number;
  /** Grapheme widths, for a box longer than a line. */
  parts: number[];
  space: boolean;
  /** Ends in an opening bracket or quote, which keeps what follows. */
  open: boolean;
}

/** The part of `Intl.Segmenter` used here; the package targets ES2020. */
interface TextSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}
type Granularity = 'grapheme' | 'word';

const SegmenterCtor = (
  Intl as unknown as {
    Segmenter?: new (
      locale: string | undefined,
      options: { granularity: Granularity },
    ) => TextSegmenter;
  }
).Segmenter;

// Without `Intl.Segmenter`: code points for graphemes, and runs of word
// characters, runs of spaces and single other characters for words.
const FALLBACK_WORD_RE = /[\p{L}\p{N}_]+|[ \t]+|[^]/gu;
const fallbackSegmenter = (granularity: Granularity): TextSegmenter => ({
  segment: (input) =>
    (granularity === 'grapheme'
      ? Array.from(input)
      : (input.match(FALLBACK_WORD_RE) ?? [])
    ).map((segment) => ({ segment })),
});

const segmenters = new Map<Granularity, TextSegmenter>();
function segmenterFor(granularity: Granularity): TextSegmenter {
  let segmenter = segmenters.get(granularity);
  if (!segmenter) {
    segmenter = SegmenterCtor
      ? new SegmenterCtor(undefined, { granularity })
      : fallbackSegmenter(granularity);
    segmenters.set(granularity, segmenter);
  }
  return segmenter;
}

/** The unbreakable boxes of one paragraph, with the spaces between them. */
function boxesOf(paragraph: string, advance: (g: string) => number): Box[] {
  const graphemeSegmenter = segmenterFor('grapheme');
  const wordSegmenter = segmenterFor('word');
  const boxes: Box[] = [];

  const add = (text: string, parts: number[]) => {
    const width = parts.reduce((sum, part) => sum + part, 0);
    const previous = boxes[boxes.length - 1];
    const sticks = text.length === 1 && STICKS_TO_PREVIOUS.has(text);
    const open = STICKS_TO_NEXT.has(text[text.length - 1] ?? '');
    if (previous && !previous.space && (sticks || previous.open)) {
      previous.width += width;
      previous.parts.push(...parts);
      previous.open = open;
      return;
    }
    boxes.push({ width, parts, space: false, open: open && text.length === 1 });
  };

  const addRun = (run: string, unbreakable: boolean) => {
    const segments = unbreakable
      ? [run]
      : [...wordSegmenter.segment(run)].map((entry) => entry.segment);
    for (const segment of segments) {
      const graphemes = [...graphemeSegmenter.segment(segment)].map(
        (entry) => entry.segment,
      );
      if (graphemes.every((g) => SPACE_RE.test(g))) {
        for (const g of graphemes) {
          boxes.push({
            width: g === '\t' ? advance(' ') * 8 : advance(g),
            parts: [],
            space: true,
            open: false,
          });
        }
      } else if (graphemes.some((g) => CJK_RE.test(g))) {
        // CJK breaks between any two characters.
        for (const g of graphemes) add(g, [advance(g)]);
      } else {
        add(segment, graphemes.map(advance));
      }
    }
  };

  // A URL is one box: it breaks only where it runs out of line.
  let at = 0;
  for (const [start, end] of urlSpans(paragraph)) {
    if (start > at) addRun(paragraph.slice(at, start), false);
    addRun(paragraph.slice(start, end), true);
    at = end;
  }
  if (at < paragraph.length) addRun(paragraph.slice(at), false);
  return boxes;
}

/**
 * Lines `text` wraps to in a column `maxWidth` wide (thousandths of an em),
 * with whitespace preserved as the nodes render it.
 */
export function countWrappedLines(
  text: string,
  maxWidth: number,
  advance: (grapheme: string) => number,
): number {
  // Advances are rounded; a line that fits by less than that still fits.
  const limit = maxWidth + 0.5;
  let lines = 0;
  for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
    let used = 0;
    // Spaces before the next box. At the end of a line they hang past the
    // edge instead of wrapping.
    let pending = 0;
    let count = 1;
    for (const box of boxesOf(paragraph, advance)) {
      if (box.space) {
        pending += box.width;
        continue;
      }
      if (used + pending + box.width <= limit) {
        used += pending + box.width;
        pending = 0;
        continue;
      }
      if (used > 0 || pending > 0) {
        count += 1;
        used = 0;
        pending = 0;
      }
      if (box.width <= limit) {
        used = box.width;
        continue;
      }
      for (const part of box.parts) {
        if (used > 0 && used + part > limit) {
          count += 1;
          used = 0;
        }
        used += part;
      }
    }
    lines += count;
  }
  return lines;
}

/**
 * The text a Question node renders: its label, or the start of its first
 * message while it has none. The web renderer's `getQuestionDisplayText`.
 */
export function questionDisplayText(data: {
  label?: unknown;
  content?: unknown;
}): string {
  const label = typeof data.label === 'string' ? data.label.trim() : '';
  if (label) return label;
  const preview = typeof data.content === 'string' ? data.content.trim() : '';
  return preview.length <= QUESTION_PREVIEW_MAX_CHARS
    ? preview
    : `${preview.slice(0, QUESTION_PREVIEW_MAX_CHARS).trimEnd()}…`;
}

export interface TextBoxInput {
  text: string;
  /** Outer node width in canvas px. */
  width: number;
  fontSize: number;
  weight: Weight;
  /** `data.style.fontFamily`; only `mono` changes the advances. */
  fontFamily?: string;
}

/** Outer height of a renderer-sized text box, in canvas px. */
export function estimateTextBoxHeight(
  input: TextBoxInput,
  metrics: TextBoxMetrics,
): number {
  const { fontSize } = input;
  const scale = fontSize / metrics.baseFontSize;
  const insetX = metrics.paddingX * scale;
  const insetY = metrics.paddingY * scale;
  const lineHeight = fontSize * metrics.lineHeight;
  const contentWidth = Math.max(input.width - insetX * 2, 1);

  const table = ASCII_ADVANCES[input.weight];
  // Serif and handwriting stacks are not measured; they run wider than the
  // default, so lean the same way the size correction does.
  const family = input.fontFamily ?? 'default';
  const tracking =
    latinTracking(fontSize) +
    (family === 'serif' ? 30 : family === 'hand' ? 60 : 0);
  const mono = family === 'mono';
  const lines = countWrappedLines(
    input.text || metrics.placeholder,
    (contentWidth / fontSize) * 1000,
    (grapheme) => advanceOf(grapheme, table, tracking, mono),
  );
  return (
    Math.max(Math.ceil(lines * lineHeight), lineHeight) +
    insetY * 2 +
    metrics.shellHeight
  );
}

/**
 * The box a Text or Question node renders at, or `undefined` when the node
 * is not one of the two or has no authored width to wrap in. Requires
 * hydrated content.
 */
export function estimateNodeTextBox(
  node: Node,
): { width: number; height: number } | undefined {
  if (node.type !== 'text' && node.type !== 'question') return undefined;
  const width = (node.style as { width?: unknown } | undefined)?.width;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0)
    return undefined;

  const data = (node.data ?? {}) as Record<string, unknown>;
  const style = (data['style'] ?? {}) as Record<string, unknown>;
  const question = node.type === 'question';
  const metrics = question ? QUESTION_BOX_METRICS : TEXT_BOX_METRICS;
  const authored = style['fontSize'];
  const fontSize =
    typeof authored === 'number' && Number.isFinite(authored) && authored > 0
      ? authored
      : metrics.baseFontSize;

  const content = typeof data['content'] === 'string' ? data['content'] : '';
  const text = question ? questionDisplayText(data) : content;

  const height = estimateTextBoxHeight(
    {
      text,
      width,
      fontSize,
      weight: question
        ? 'medium'
        : style['fontWeight'] === 'bold'
          ? 'bold'
          : 'normal',
      fontFamily:
        !question && typeof style['fontFamily'] === 'string'
          ? style['fontFamily']
          : undefined,
    },
    metrics,
  );
  return { width, height: Math.ceil(height) };
}
