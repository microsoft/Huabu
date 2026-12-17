// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Admission } from '../web/admission.js';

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

/** Pages scanned at once; a batch can name many, each read whole (up to 8 MiB). */
const scans = new Admission(4);

/** Longest `data:` header (media type and parameters) before its comma. */
const MAX_DATA_HEADER = 256;
/** Characters that end a `data:` URI in HTML, CSS or script source. */
const DATA_URI_END = new Set(['"', "'", '`', '(', ')', '<', '>', '\\']);

const RETRY_ADVICE =
  'The write was refused and nothing changed. Make the page smaller: resize or drop images, show a part of the Space per page rather than all of it, and put data in Data Nodes bound through interactiveView instead of embedding it. A static page (no interactiveView) may also reference large images as uploaded files by name (<img src="artifact-….png" loading="lazy">); an Interactive View can only show inline data: images. Then upload the page again and resend this command.';

/**
 * Total length of the `data:` URIs in `source`, in one pass.
 *
 * A URI ends at a quote, bracket, backtick or backslash, not at whitespace: a
 * browser drops line breaks from a quoted `src`, so wrapped base64 is still
 * one image.
 */
export function inlineDataBytes(source: string): number {
  let total = 0;
  let from = 0;
  // The scheme is case-insensitive; lengths are unchanged for the ASCII that
  // matters (the caller decodes the page as latin1).
  const lower = source.toLowerCase();
  for (;;) {
    const start = lower.indexOf('data:', from);
    if (start === -1) return total;
    from = start + 5;
    // The header must reach a comma within a bounded distance, with no
    // delimiter before it; otherwise this is not a data URI.
    let comma = -1;
    for (
      let i = from;
      i < source.length && i < from + MAX_DATA_HEADER;
      i += 1
    ) {
      const c = source[i] as string;
      if (c === ',') {
        comma = i;
        break;
      }
      // A header has no colon, so a later `data:` never lies inside this scan.
      if (c === ':' || DATA_URI_END.has(c)) break;
    }
    if (comma === -1) continue;
    let end = comma + 1;
    while (end < source.length && !DATA_URI_END.has(source[end] as string)) {
      end += 1;
    }
    total += end - start;
    from = end;
  }
}

function sizeProblem(name: string, size: number): string | null {
  return size > MAX_AGENT_PAGE_BYTES
    ? `Page ${name} is ${mib(size)}, over the ${mib(MAX_AGENT_PAGE_BYTES)} limit. ${RETRY_ADVICE}`
    : null;
}

function inlineProblem(name: string, inline: number): string | null {
  return inline > MAX_AGENT_PAGE_INLINE_BYTES
    ? `Page ${name} embeds ${kib(inline)} of inline data: images or fonts, over the ${kib(MAX_AGENT_PAGE_INLINE_BYTES)} limit. ${RETRY_ADVICE}`
    : null;
}

/**
 * A page the Agent is about to store, as a message the Agent can act on;
 * `null` when acceptable. Checked before the bytes are written, so a refused
 * page leaves nothing behind.
 */
export function agentPageBytesProblem(
  name: string,
  bytes: Buffer,
): string | null {
  return (
    sizeProblem(name, bytes.length) ??
    // Only a page larger than the inline budget can exceed it.
    (bytes.length > MAX_AGENT_PAGE_INLINE_BYTES
      ? inlineProblem(name, inlineDataBytes(bytes.toString('latin1')))
      : null)
  );
}

/** A stored page the Agent may not attach, as a message; `null` when acceptable. */
export async function agentPageProblem(
  artifacts: BlobScope,
  key: string,
): Promise<string | null> {
  const info = await artifacts.head(key);
  if (!info) return null;
  const tooBig = sizeProblem(key, info.size);
  if (tooBig || info.size <= MAX_AGENT_PAGE_INLINE_BYTES) return tooBig;
  return scans.run(async () => {
    const read = await artifacts.open(key);
    if (!read) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of read.body) chunks.push(chunk as Buffer);
    return agentPageBytesProblem(key, Buffer.concat(chunks));
  });
}

/** A `data:` URI used as a web node's `src`, as a message; `null` when acceptable. */
export function agentDataSrcProblem(src: string): string | null {
  return src.length > MAX_AGENT_PAGE_INLINE_BYTES
    ? `The data: src is ${kib(src.length)}, over the ${kib(MAX_AGENT_PAGE_INLINE_BYTES)} limit. Upload the page as an .html file and set src to the uploaded file name instead. ${RETRY_ADVICE}`
    : null;
}
