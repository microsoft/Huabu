// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * How a passage of a document is written down as a quotation, and how a
 * quotation is read back as the text a reader sees. Kept apart from the
 * editor so that code which only reads quotations does not load it.
 */

/** Marks, in text read from the document, where an image's reference begins. */
export const IMAGE_OPEN = '\uE000';
/** Marks where it ends. */
export const IMAGE_CLOSE = '\uE001';

/**
 * Text read from the document with its images marked between private-use
 * characters, as a quotation: the images become their Markdown references and
 * literal image syntax in the text is escaped, so only a real image is read
 * as one later.
 */
export function quotationText(raw: string): string {
  return raw
    .split(new RegExp(`(${IMAGE_OPEN}[^${IMAGE_CLOSE}]*${IMAGE_CLOSE})`))
    .map((part, index) =>
      index % 2 ? part.slice(1, -1) : part.replace(/!\[/g, '!\\['),
    )
    .join('');
}

/**
 * A quotation as the text its document shows: every image reference left
 * out, whatever it points at, and literal image syntax as it was typed. The
 * inverse of {@link quotationText} for the text, used to find a quotation in
 * a rendered document.
 */
export function quotationDisplayText(quote: string): string {
  return (
    quote
      // A real image: its opening is not escaped. A source may hold one
      // pair of parentheses.
      .replace(/(?<!\\)!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '')
      .replace(/!\\\[/g, '![')
  );
}

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The text captured on either side of a quotation, to tell equal text apart. */
export interface QuoteContext {
  before: string;
  after: string;
}

/** Where a quotation lies among the blocks of a document. */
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
export function findQuotation(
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
