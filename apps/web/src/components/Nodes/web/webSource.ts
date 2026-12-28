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
  return src.startsWith('data:') || !/\.mhtml$/i.test(src);
}
