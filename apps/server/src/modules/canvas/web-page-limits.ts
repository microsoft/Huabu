// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { BlobScope } from '../storage/ports/blob.js';

/**
 * Size limits on the HTML pages an Agent attaches to a `web` node.
 *
 * - Total size, `MAX_AGENT_PAGE_BYTES`: 8 MiB. The Agent reads files back
 *   through `fs_read`, which stops at 10 MiB, so a page it wrote stays
 *   readable and editable by it. A typical page is tens of KB.
 * - Inline `data:` payloads, `MAX_AGENT_PAGE_INLINE_BYTES`: 512 KiB in total,
 *   and the same bound on a `data:` URI used as the node's `src`. Preprocessing
 *   copies every inline image verbatim into the node's Markdown, which is sent
 *   to every page that opens the Space and is read back into Agent context,
 *   and which the reader and preview refuse above `MAX_RENDER_CHARS` (1 M
 *   characters). A 2 MB page carrying 37 inline images (1.72 MB of base64) put
 *   more than that into every one of those. Half a MiB holds a dozen
 *   screenshots or any number of icons; larger images belong in files of their
 *   own.
 *
 * A single-file page is still the normal shape: only unusually heavy ones are
 * refused, and the refusal says what to do.
 */
export const MAX_AGENT_PAGE_BYTES = 8 * 1024 * 1024;
export const MAX_AGENT_PAGE_INLINE_BYTES = 512 * 1024;

const mib = (bytes: number): string =>
  `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
const kib = (bytes: number): string => `${Math.round(bytes / 1024)} KiB`;

/** `data:` URI, up to the delimiter that ends it in HTML, CSS or JS source. */
const DATA_URI_RE = /data:[\w.+-]+\/[\w.+-]+[^\s"'()<>,]*,[^\s"'()<>\\]*/gi;

const RETRY_ADVICE =
  'The write was refused and nothing changed. Upload each large image as its own file and reference it by that file name (<img src="artifact-….png" loading="lazy">), keep only small icons inline, put data in Data Nodes bound through interactiveView instead of embedding it, and show a part of the Space per page rather than all of it. Then upload the page again and resend this command.';

/** Total length of the `data:` URIs in `source`. */
export function inlineDataBytes(source: string): number {
  let total = 0;
  for (const match of source.matchAll(DATA_URI_RE)) total += match[0].length;
  return total;
}

/** A web page the Agent may not attach, as a message the Agent can act on; `null` when acceptable. */
export async function agentPageProblem(
  artifacts: BlobScope,
  key: string,
): Promise<string | null> {
  const info = await artifacts.head(key);
  if (!info) return null;
  if (info.size > MAX_AGENT_PAGE_BYTES) {
    return `Page ${key} is ${mib(info.size)}, over the ${mib(MAX_AGENT_PAGE_BYTES)} limit. ${RETRY_ADVICE}`;
  }
  // Only a page larger than the inline budget can exceed it.
  if (info.size <= MAX_AGENT_PAGE_INLINE_BYTES) return null;
  const read = await artifacts.open(key);
  if (!read) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of read.body) chunks.push(chunk as Buffer);
  const inline = inlineDataBytes(Buffer.concat(chunks).toString('latin1'));
  return inline > MAX_AGENT_PAGE_INLINE_BYTES
    ? `Page ${key} embeds ${kib(inline)} of inline data: images or fonts, over the ${kib(MAX_AGENT_PAGE_INLINE_BYTES)} limit. ${RETRY_ADVICE}`
    : null;
}

/** A `data:` URI used as a web node's `src`, as a message; `null` when acceptable. */
export function agentDataSrcProblem(src: string): string | null {
  return src.length > MAX_AGENT_PAGE_INLINE_BYTES
    ? `The data: src is ${kib(src.length)}, over the ${kib(MAX_AGENT_PAGE_INLINE_BYTES)} limit. Upload the page as an .html file and set src to the uploaded file name instead; ${RETRY_ADVICE}`
    : null;
}
