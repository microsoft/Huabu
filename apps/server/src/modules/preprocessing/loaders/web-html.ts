// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Raw page HTML -> Markdown snapshot (Readability + turndown over linkedom).
 *
 * Parsing and extraction are synchronous and grow with the page's size and
 * nesting (a 1.5 MB page nested 200 deep takes seconds), so the Server runs
 * this only inside `web-html.worker.ts`; see `snapshotHtml` in `web.loader.ts`.
 */

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

import type { WebSnapshot } from './web.loader.js';

function absoluteUrl(maybeRelative: string, baseUrl: string): string {
  try {
    return new URL(maybeRelative, baseUrl).toString();
  } catch {
    return maybeRelative;
  }
}

function pickMetaContent(
  doc: Document,
  selectors: string[],
): string | undefined {
  for (const selector of selectors) {
    const el = doc.querySelector(selector);
    const value = el?.getAttribute('content')?.trim();
    if (value) return value;
  }
  return undefined;
}

function pickFavicon(doc: Document, baseUrl?: string): string | undefined {
  const link =
    doc.querySelector('link[rel="icon"]') ??
    doc.querySelector('link[rel="shortcut icon"]') ??
    doc.querySelector('link[rel="apple-touch-icon"]');
  const href = link?.getAttribute('href')?.trim();
  if (!href) return undefined;
  return baseUrl ? absoluteUrl(href, baseUrl) : href;
}

/** Elements whose content is code or markup, never text a reader sees. */
const NON_VISIBLE_SELECTOR = 'script, style, noscript, template';

let turndownInstance: TurndownService | null = null;
function getTurndown(): TurndownService {
  if (turndownInstance) return turndownInstance;
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '_',
  });
  // Drop noisy nodes that Readability sometimes leaves behind.
  td.remove(['script', 'style', 'noscript', 'iframe']);
  turndownInstance = td;
  return td;
}

/**
 * Run Readability + turndown over raw HTML and return a normalized snapshot.
 *
 * `baseUrl` is used to resolve relative `<img>` / favicon URLs into absolute
 * ones so the markdown / metadata is portable.
 */
export function htmlToSnapshot(rawHtml: string, baseUrl?: string): WebSnapshot {
  // linkedom's `parseHTML` gives us a DOM that Readability understands.
  // We pass the URL hint so Readability can resolve in-article links.
  const { document } = parseHTML(rawHtml);

  // Pull head metadata BEFORE Readability runs — Readability strips most of
  // the original `<head>`.
  const metaTitle =
    pickMetaContent(document, [
      'meta[property="og:title"]',
      'meta[name="twitter:title"]',
    ]) ?? document.querySelector('title')?.textContent?.trim();
  const metaImage = pickMetaContent(document, [
    'meta[property="og:image"]',
    'meta[name="twitter:image"]',
    'meta[name="twitter:image:src"]',
  ]);
  const metaSiteName = pickMetaContent(document, [
    'meta[property="og:site_name"]',
    'meta[name="application-name"]',
  ]);
  const favicon = pickFavicon(document, baseUrl);

  // Readability mutates the document; clone it via re-parse to keep the
  // original around for fallback querying below.
  const readabilityDoc = parseHTML(rawHtml).document;
  const reader = new Readability(readabilityDoc as unknown as Document, {
    charThreshold: 200,
  });
  const article = reader.parse();

  const articleHtml = article?.content?.trim() ?? '';
  const articleTitle = article?.title?.trim() || metaTitle || undefined;

  let markdown = '';
  if (articleHtml) {
    markdown = getTurndown().turndown(articleHtml).trim();
  } else {
    // Readability failed (very short pages, login walls, etc.) — fall back
    // to the body's visible text so we still persist *something* useful.
    // `textContent` would also return script, style and template source: for
    // a page that keeps its data in an inline script that is the whole body.
    const body = document.querySelector('body');
    body
      ?.querySelectorAll(NON_VISIBLE_SELECTOR)
      .forEach((node) => node.remove());
    const text = body?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    markdown = text;
  }

  // Resolve relative image URLs inside the markdown to absolute so the
  // node renders correctly outside the original site.
  if (baseUrl) {
    markdown = markdown.replace(
      /(!\[[^\]]*\]\()([^)\s]+)/g,
      (_match, prefix: string, url: string) =>
        `${prefix}${absoluteUrl(url, baseUrl)}`,
    );
  }

  const metadata: WebSnapshot['metadata'] = {};
  if (metaImage) {
    metadata.image = baseUrl ? absoluteUrl(metaImage, baseUrl) : metaImage;
  }
  if (favicon) metadata.favicon = favicon;
  if (metaSiteName) metadata.siteName = metaSiteName;

  return {
    content: markdown,
    title: articleTitle,
    metadata,
  };
}
