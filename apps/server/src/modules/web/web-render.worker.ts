// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Worker-thread entry point for Markdown -> sanitized HTML rendering.
 *
 * `marked` backtracks super-linearly on some inputs (a few KB of `[a](` takes
 * seconds, tens of KB takes hours), so the Server never runs it on its own
 * event loop; see `web-render.ts`. This file is self-contained on purpose: it
 * is loaded as a standalone worker and must not pull in Server modules.
 */

import { parentPort } from 'node:worker_threads';

import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

import type { WebRenderKind } from './web-render.js';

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

/**
 * Convert markdown to sanitized HTML for compact node preview.
 * Strips links (replaced with plain text) and images entirely.
 */
function toPreviewHtml(markdown: string): string {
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
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'div',
      'span',
    ],
    allowedAttributes: {
      code: ['class'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
    },
  });

  return clean;
}

const RENDERERS: Record<WebRenderKind, (markdown: string) => string> = {
  reader: toReaderHtml,
  preview: toPreviewHtml,
};

parentPort?.on(
  'message',
  (job: { id: number; kind: WebRenderKind; markdown: string }) => {
    try {
      parentPort?.postMessage({
        id: job.id,
        ok: true,
        html: RENDERERS[job.kind](job.markdown),
      });
    } catch (error) {
      parentPort?.postMessage({
        id: job.id,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
);
