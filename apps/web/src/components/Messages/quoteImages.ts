// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  splitMarkdownArtifactImages,
  type MarkdownImageSegment,
} from '@huabu/shared';

export type QuoteSegment = MarkdownImageSegment;

/**
 * A quotation split into its text and the artifact images it carries, in
 * order. A quotation from a Note holds an image as its Markdown reference;
 * the split is Markdown-aware, so it agrees with what the server attaches.
 */
export function splitQuoteImages(quote: string): QuoteSegment[] {
  return splitMarkdownArtifactImages(quote);
}

/** The quotation as plain text, each image named by `imageLabel`. */
export function quoteAsText(quote: string, imageLabel: string): string {
  return splitQuoteImages(quote)
    .map((segment) => ('image' in segment ? `[${imageLabel}]` : segment.text))
    .join('');
}
