// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parseArtifactRef } from '@huabu/shared';

const IMAGE_REFERENCE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

export type QuoteSegment = { text: string } | { image: string };

/**
 * A quotation split into its text and the artifact images it carries, in
 * order. A quotation from a Note holds an image as its Markdown reference;
 * anything that is not an artifact stays text.
 */
export function splitQuoteImages(quote: string): QuoteSegment[] {
  const segments: QuoteSegment[] = [];
  let last = 0;
  for (const match of quote.matchAll(IMAGE_REFERENCE)) {
    const src = match[1] ?? '';
    if (!parseArtifactRef(src)) continue;
    if (match.index > last) {
      segments.push({ text: quote.slice(last, match.index) });
    }
    segments.push({ image: src });
    last = match.index + match[0].length;
  }
  if (last < quote.length) segments.push({ text: quote.slice(last) });
  return segments;
}

/** The quotation as plain text, each image named by `imageLabel`. */
export function quoteAsText(quote: string, imageLabel: string): string {
  return splitQuoteImages(quote)
    .map((segment) => ('image' in segment ? `[${imageLabel}]` : segment.text))
    .join('');
}
