// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Worker-thread entry point for the reader view's Markdown -> sanitized HTML.
 *
 * `marked` backtracks super-linearly on some inputs (a few KB of `[a](` takes
 * seconds, tens of KB takes hours), so the Server never runs it on its own
 * event loop; see `web-render.ts`. This file is self-contained on purpose: it
 * is loaded as a standalone worker and must not pull in Server modules.
 */

import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

import { serveWorkerJobs } from './worker-protocol.js';

function toReaderHtml(markdown: string): string {
  const rawHtml = marked.parse(markdown) as string;

  const clean = sanitizeHtml(rawHtml, {
    allowedTags: [
      'p',
      'br',
      'hr',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'blockquote',
      'pre',
      'code',
      'ul',
      'ol',
      'li',
      'strong',
      'em',
      'del',
      'a',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'div',
      'span',
      'img',
      'figure',
      'figcaption',
    ],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      code: ['class'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
      img: [
        'src',
        'alt',
        'title',
        'width',
        'height',
        'loading',
        'referrerpolicy',
      ],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: {
      a: (tagName: string, attribs: Record<string, string>) => {
        const href = typeof attribs.href === 'string' ? attribs.href : '';
        return {
          tagName,
          attribs: {
            ...attribs,
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
          },
        };
      },
      img: (tagName: string, attribs: Record<string, string>) => {
        const src = typeof attribs.src === 'string' ? attribs.src : '';
        return {
          tagName,
          attribs: {
            ...attribs,
            src,
            loading: 'lazy',
            referrerpolicy: 'no-referrer',
          },
        };
      },
    },
  });

  return clean;
}

serveWorkerJobs(toReaderHtml);
