// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

const REMOTE_URL_RE = /^https?:\/\//i;

/** A page stored in the Space (a file key or `data:` URI), not a remote site. */
export function isLocalWebSource(src: unknown): boolean {
  return typeof src === 'string' && src !== '' && !REMOTE_URL_RE.test(src);
}
