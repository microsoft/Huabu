// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Image inlining for vision content parts.
 *
 * Resolves an attachment's image URL into base64 bytes the LLM can
 * actually see, or a typed "skipped" outcome the caller can surface as a
 * textual placeholder. Handles three source shapes:
 *   - canvas-scoped artifact keys / URLs (via the shared artifact helper),
 *   - already-baked `data:` URLs,
 *   - external `http(s)` URLs (streamed, with a hard byte cap).
 *
 * Lives apart from `attachments.ts` because byte-wrangling (data-URL
 * parsing, streaming caps, fetch) is a self-contained concern: the
 * attachment renderer only cares whether it got bytes back.
 */

import { downscaleForVision } from './image-downscale.js';
import { isVisionImageMime } from '../../../../utils/mime.js';
import { resolveArtifactImageUrl } from '../../../artifact/utils.js';
import { outboundFetch } from '../../../security/outbound.js';

/**
 * Hard cap on the decoded byte size of an image we are willing to
 * inline as base64 in a vision content part. Anything larger is
 * dropped (an explanatory text part is emitted in its place so the
 * agent can request a downsampled version) so a hostile or
 * accidentally-huge artifact cannot blow up the Node process — and,
 * just as importantly, so the resulting request body stays below
 * every upstream LLM provider's body-size limit. Most providers
 * we target reject requests around 8–10 MB total; vision-capable
 * Copilot endpoints can be tighter still. 4 MB per image leaves
 * head-room for system prompt + tool schemas + multiple attachments
 * without tripping `413 Request Entity Too Large` from the provider.
 */
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

/** The media type without parameters and in lower case, which is how the type checks compare it. */
function baseMimeType(mimeType: string): string {
  return mimeType.split(';')[0].trim().toLowerCase();
}

/**
 * Largest image read in order to shrink it. An image above the inline cap is
 * reduced to fit rather than left out, which needs its bytes; beyond this it is
 * left out without reading them all, so a huge file cannot exhaust the heap.
 */
export const MAX_DOWNSCALE_SOURCE_BYTES = 20 * 1024 * 1024;

/** Decoded byte size of a base64 string (no allocation). */
function base64DecodedByteLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (b64.charCodeAt(len - 1) === 61 /* '=' */) padding++;
  if (b64.charCodeAt(len - 2) === 61 /* '=' */) padding++;
  return Math.floor((len * 3) / 4) - padding;
}

/**
 * Outcome of resolving an image URL for vision inlining.
 *
 * - `inline`: we have base64 bytes the LLM can see.
 * - `skipped`: we resolved the URL but the image was too large to
 *   inline (`reason: 'too_large'`), the source wasn't an image
 *   (`reason: 'not_image'` / `'fetch_failed'`), or its media type is one
 *   no vision provider accepts (`reason: 'unsupported_type'`). The caller
 *   should surface a textual placeholder instead of dropping the part
 *   silently — the agent then knows to ask for a downsampled
 *   version or to inspect the node directly.
 */
export type ResolvedImage =
  | {
      kind: 'inline';
      data: string;
      mimeType: string;
      /** Set when the image was shrunk to fit: what it was. */
      downscaledFrom?: { width: number; height: number; sizeBytes: number };
    }
  | {
      kind: 'skipped';
      reason: 'too_large' | 'not_image' | 'fetch_failed' | 'unsupported_type';
      sizeBytes?: number;
      mimeType?: string;
    };

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(url);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

/**
 * The ` scaled_from="WxH, N MB"` attribute for the caption of an image that was
 * shrunk to fit, or nothing when it was not, so the model knows detail may be
 * missing.
 */
export function scaledFromAttribute(resolved: ResolvedImage): string {
  if (resolved.kind !== 'inline' || !resolved.downscaledFrom) return '';
  const { width, height, sizeBytes } = resolved.downscaledFrom;
  return ` scaled_from="${width}x${height}, ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB"`;
}

/**
 * The image as it is when it fits in `maxBytes`, shrunk to fit when it does not,
 * and skipped as too large only when it cannot be shrunk.
 */
async function fit(
  data: string,
  mimeType: string,
  sizeBytes: number,
  maxBytes: number,
): Promise<ResolvedImage> {
  if (sizeBytes <= maxBytes) return { kind: 'inline', data, mimeType };
  const reduced = await downscaleForVision(
    Buffer.from(data, 'base64'),
    baseMimeType(mimeType),
    maxBytes,
  );
  if (!reduced)
    return { kind: 'skipped', reason: 'too_large', sizeBytes, mimeType };
  return {
    kind: 'inline',
    data: reduced.data.toString('base64'),
    mimeType: reduced.mimeType,
    downscaledFrom: { ...reduced.from, sizeBytes },
  };
}

export async function resolveImageUrl(
  url: string,
  defaultCanvasId: string | null,
  options: {
    /**
     * Largest decoded image to return, in bytes. Defaults to the inline cap; a
     * caller that shrinks the image before it is sent may allow a larger source.
     */
    maxBytes?: number;
  } = {},
): Promise<ResolvedImage> {
  const maxBytes = options.maxBytes ?? MAX_INLINE_IMAGE_BYTES;
  // Bytes are read up to this, so an image over `maxBytes` can be shrunk, but
  // only a type that can be shrunk is worth reading further for.
  const readLimitFor = (mimeType: string) => {
    const base = baseMimeType(mimeType);
    return base === 'image/png' || base === 'image/jpeg'
      ? Math.max(maxBytes, MAX_DOWNSCALE_SOURCE_BYTES)
      : maxBytes;
  };
  // Canvas-scoped artifacts + already-baked data: URLs go through the
  // shared helper. It returns the input unchanged for unrelated URLs
  // (external http(s), bare paths, etc.).
  //
  // `defaultCanvasId` is used when `url` is a bare artifact key
  // (`<id><ext>`) rather than a full URL. Bare keys are the canonical
  // form that the front-end now sends; full URLs are kept for legacy
  // / external references.
  const resolved = await resolveArtifactImageUrl(url, defaultCanvasId);
  if (resolved.startsWith('data:')) {
    const parsed = parseDataUrl(resolved);
    if (!parsed) {
      return { kind: 'skipped', reason: 'not_image' };
    }
    // Media type first: an unusable type stays unusable at any size, and
    // the caller's recovery advice differs between the two outcomes.
    if (!isVisionImageMime(parsed.mimeType)) {
      return {
        kind: 'skipped',
        reason: 'unsupported_type',
        mimeType: parsed.mimeType,
      };
    }
    // Apply the same byte cap we enforce on external fetches — a
    // multi-MB canvas artifact would otherwise sail through and tip
    // the request over the upstream LLM's body limit.
    const sizeBytes = base64DecodedByteLength(parsed.data);
    if (sizeBytes > readLimitFor(parsed.mimeType)) {
      return {
        kind: 'skipped',
        reason: 'too_large',
        sizeBytes,
        mimeType: parsed.mimeType,
      };
    }
    return fit(parsed.data, parsed.mimeType, sizeBytes, maxBytes);
  }

  // External image URLs: fetch and inline as base64 so the LLM can see them.
  if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
    try {
      const res = await outboundFetch(resolved, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { kind: 'skipped', reason: 'fetch_failed' };
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.startsWith('image/')) {
        return { kind: 'skipped', reason: 'not_image' };
      }
      if (!isVisionImageMime(contentType)) {
        return {
          kind: 'skipped',
          reason: 'unsupported_type',
          mimeType: contentType.split(';')[0],
        };
      }

      // Cap the inlined payload so a hostile / accidentally-huge URL
      // (e.g. a multi-GB camera RAW served from a CDN) cannot exhaust
      // the Node process's heap. We honour Content-Length up-front when
      // present, and stream-read otherwise so we can stop reading the
      // moment the cap is exceeded — without this, `arrayBuffer()`
      // happily buffers the whole response regardless of size.
      const readLimit = readLimitFor(contentType);
      const declaredSize = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declaredSize) && declaredSize > readLimit) {
        return {
          kind: 'skipped',
          reason: 'too_large',
          sizeBytes: declaredSize,
          mimeType: contentType.split(';')[0],
        };
      }

      const body = res.body;
      if (!body) {
        // No streamable body — fall back to the buffered path but still
        // bound the result.
        const buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.byteLength > readLimit) {
          return {
            kind: 'skipped',
            reason: 'too_large',
            sizeBytes: buffer.byteLength,
            mimeType: contentType.split(';')[0],
          };
        }
        return fit(
          buffer.toString('base64'),
          contentType.split(';')[0],
          buffer.byteLength,
          maxBytes,
        );
      }

      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > readLimit) {
          // Release the stream so the underlying connection can close.
          await reader.cancel().catch(() => {});
          return {
            kind: 'skipped',
            reason: 'too_large',
            sizeBytes: total,
            mimeType: contentType.split(';')[0],
          };
        }
        chunks.push(value);
      }
      const buffer = Buffer.concat(chunks);
      return fit(
        buffer.toString('base64'),
        contentType.split(';')[0],
        buffer.byteLength,
        maxBytes,
      );
    } catch {
      return { kind: 'skipped', reason: 'fetch_failed' };
    }
  }

  // Unknown scheme (bare relative path, etc.) — we can't load bytes.
  return { kind: 'skipped', reason: 'fetch_failed' };
}
