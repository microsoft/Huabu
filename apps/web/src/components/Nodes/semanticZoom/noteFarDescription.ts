// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  markdownExcerptRows,
  stripMarkdown,
} from '@huabu/shared/canvas-engine';

function comparisonKey(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?。！？:：]+$/u, '')
    .toLowerCase();
}

function withoutHtmlMedia(markdown: string): string {
  return markdown
    .replace(/<figcaption\b[^>]*>[\s\S]*?<\/figcaption\s*>/gi, '')
    .replace(/<img\b[^>]*>/gi, '');
}

/** A plain-text excerpt of prose and lists, using the shared Markdown parser. */
export function noteFarDescription(
  markdown: string,
  title: string,
): string | undefined {
  return noteFarLabel(markdown, title).description;
}

export function noteFarLabel(markdown: string, label: string) {
  const rows = markdownExcerptRows(withoutHtmlMedia(markdown), {
    includeImages: true,
    includeHeadings: true,
  });
  const heading = rows.find((row) => row.heading === 1);
  const title = heading?.text ?? label;
  const titleKey = comparisonKey(heading ? title : stripMarkdown(label));
  const excerpt = rows.filter(
    (row) =>
      row !== heading &&
      (row.image ||
        row.heading ||
        (/[\p{L}\p{N}]/u.test(row.text) &&
          comparisonKey(row.text) !== titleKey)),
  );
  return {
    title,
    description:
      excerpt
        .map(({ text, heading }) => (heading ? '' : text))
        .filter(Boolean)
        .join(' ') || undefined,
    excerpt,
  };
}
