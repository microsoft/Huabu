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
