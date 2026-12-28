// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { hasMissingFile } from '../missingFile';

import type { WebNodeData } from '@huabu/shared';

const REMOTE_URL_RE = /^https?:\/\//i;

/** A page stored in the Space (a file key or `data:` URI), not a remote site. */
export function isLocalWebSource(src: unknown): boolean {
  return typeof src === 'string' && src !== '' && !REMOTE_URL_RE.test(src);
}

/** A still preview can become live on zoom; an archive cannot run the probe. */
export function canAnnotateWebPage(data: WebNodeData): boolean {
  const src = data.src?.trim();
  if (!src || hasMissingFile(data)) return false;
  if (!isLocalWebSource(src)) {
    return (
      'content' in data &&
      typeof data.content === 'string' &&
      !!data.content.trim()
    );
  }
  return src.startsWith('data:')
    ? parseProbeableDataPage(src) !== null
    : !/\.mhtml$/i.test(src);
}

/** The probe is ASCII, so it cannot be appended to UTF-16 or UTF-32 bytes. */
export function parseProbeableDataPage(dataUrl: string) {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) return null;
  const header = dataUrl.slice(5, comma);
  if (!/^text\/html\b/i.test(header)) return null;
  if (/charset\s*=\s*"?(utf-?16|utf-?32|ucs-?2|ucs-?4|unicode)/i.test(header))
    return null;
  const hash = dataUrl.indexOf('#', comma);
  const payload = dataUrl.slice(comma + 1, hash < 0 ? undefined : hash);
  const fragment = hash < 0 ? '' : dataUrl.slice(hash);
  // White space is allowed around the marker: `data:text/html; base64,`.
  if (!/;\s*base64\s*$/i.test(header)) {
    if (/^(%ff%fe|%fe%ff|%00%00%fe%ff)/i.test(payload)) return null;
    return { header, fragment, payload, base64: false };
  }
  try {
    const bytes = atob(decodeURIComponent(payload));
    if (
      bytes.startsWith('\xff\xfe') ||
      bytes.startsWith('\xfe\xff') ||
      bytes.startsWith('\x00\x00\xfe\xff')
    ) {
      return null;
    }
    return { header, fragment, payload: bytes, base64: true };
  } catch {
    return null;
  }
}
