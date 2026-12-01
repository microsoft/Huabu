// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * @file Auto-height hint keying and freshness.
 *
 * A persisted intrinsic height is only meaningful together with proof of
 * *what it was measured against*. That proof is the {@link AutoHeightKey}:
 * the rendering-pipeline version, content revision, and inner width. If
 * any has moved, the stored number is a usable footprint but not a
 * correct one.
 *
 * The rule this module exists to enforce: **freshness is never
 * fabricated**. A hint may only claim a key a measurement actually
 * produced it under, which is why nothing else in the codebase is
 * allowed to synthesize one.
 */

import { nodeRevisionOf } from '../change.js';
import { autoHeightContentWidth } from './compute.js';
import { questionDisplayText } from './textEstimate.js';

import type {
  AutoHeightHint,
  MeasuredSizeHint,
} from '../../types/canvas/node.js';
import type { Node } from '@xyflow/react';

/**
 * Version of the note rendering pipeline as far as height is concerned.
 *
 * Bump this whenever a change can alter the rendered height of unchanged
 * content — typography tokens, note padding, editor plugin chrome, the
 * measurement rule itself. Every stored hint becomes `stale` on the next
 * load, which costs one re-measurement per node and nothing else.
 */
export const HEIGHT_LAYOUT_VERSION = 18;

/**
 * Identity of the thing an intrinsic height was measured against.
 * Format: `` `${HEIGHT_LAYOUT_VERSION}:${revision}:${contentWidth}` ``.
 *
 * Kept as one opaque string rather than separate fields because callers
 * only ever ask "does this still apply?", which is one comparison. The
 * content width is in canvas units, excluding shell borders but including
 * host padding. Resizing reflows the document and invalidates the hint;
 * viewport zoom and node height do not.
 */
export type AutoHeightKey = string;

/**
 * The key an auto height measured *now* would be valid for.
 *
 * Requires hydrated content — persisted topology strips `data.content`,
 * so callers holding a stripped node must hydrate first, exactly as they
 * already must for {@link nodeRevisionOf}.
 */
export function autoHeightKey(node: Node): AutoHeightKey {
  const data = node.data as { content?: unknown; src?: unknown } | undefined;
  const revision = nodeRevisionOf({
    content: typeof data?.content === 'string' ? data.content : undefined,
    src: typeof data?.src === 'string' ? data.src : undefined,
  });
  return `${HEIGHT_LAYOUT_VERSION}:${revision}:${autoHeightContentWidth(node)}`;
}

/**
 * How much a stored hint can be trusted.
 *
 * - `current` — measured against the node as it is now. Usable as-is.
 * - `stale` — a real measurement, but of different content or a different
 *   rendering pipeline or width. Usable as a seed; must be re-measured.
 * - `missing` — nothing stored. The node has no footprint at all, which
 *   makes it the highest-value target for prewarming.
 */
export type AutoHeightFreshness = 'current' | 'stale' | 'missing';

export interface AutoHeightHintRead {
  /** Absent only when `freshness` is `missing`. */
  hint?: AutoHeightHint;
  freshness: AutoHeightFreshness;
}

/** Read a node's stored auto-height hint together with its freshness. */
export function readAutoHeightHint(node: Node): AutoHeightHintRead {
  const hint = (node.data as { autoHeight?: unknown } | undefined)?.autoHeight;
  if (!isAutoHeightHint(hint)) return { freshness: 'missing' };

  // A provisional measurement was committed before the content had fully
  // settled (typically undecoded images). It is a real number, so it is a
  // valid seed, but it never counts as proof.
  if (hint.provisional) return { hint, freshness: 'stale' };

  return {
    hint,
    freshness: hint.measuredFor === autoHeightKey(node) ? 'current' : 'stale',
  };
}

function isAutoHeightHint(value: unknown): value is AutoHeightHint {
  if (!value || typeof value !== 'object') return false;
  const hint = value as Partial<AutoHeightHint>;
  return (
    typeof hint.intrinsicHeight === 'number' &&
    Number.isFinite(hint.intrinsicHeight) &&
    hint.intrinsicHeight > 0 &&
    typeof hint.measuredFor === 'string'
  );
}

/**
 * Identity of the thing a renderer-owned node box was measured against:
 * `` `${HEIGHT_LAYOUT_VERSION}:${revision}:${authoredWidth | 'auto'}` ``, then
 * `:${fontSize}/${fontFamily}/${fontWeight}/${fontStyle}` when a font is authored.
 *
 * Used for the types whose size only a renderer knows (`content` height
 * policy). It proves a reported box still describes the node's content and
 * authored width; like {@link AutoHeightKey} it requires hydrated content.
 */
export type MeasuredSizeKey = string;

/** Style fields that change how a renderer-sized node lays its text out. */
const FONT_FIELDS = ['fontSize', 'fontFamily', 'fontWeight', 'fontStyle'];

/**
 * The key a box measured *now* would be valid for.
 *
 * It names everything the box depends on, so that a box of the node as it
 * was is never taken for the node as it is: the text the node renders (a
 * Question shows its label, not its body), the authored width, and the font
 * when one is authored. A node with no authored font keeps the shorter key.
 */
export function measuredSizeKey(node: Node): MeasuredSizeKey {
  const data = node.data as
    | { content?: unknown; src?: unknown; label?: unknown; style?: unknown }
    | undefined;
  const revision = nodeRevisionOf({
    content:
      node.type === 'question'
        ? questionDisplayText(data ?? {})
        : typeof data?.content === 'string'
          ? data.content
          : undefined,
    src: typeof data?.src === 'string' ? data.src : undefined,
  });
  const width = (node.style as { width?: unknown } | undefined)?.width;
  const style = (data?.style ?? {}) as Record<string, unknown>;
  const font = FONT_FIELDS.map((field) => style[field] ?? '');
  return `${HEIGHT_LAYOUT_VERSION}:${revision}:${
    typeof width === 'number' && Number.isFinite(width) ? width : 'auto'
  }${font.some((value) => value !== '') ? `:${font.join('/')}` : ''}`;
}

/**
 * The key an *estimated* box for the node is stored under.
 *
 * Never equal to a {@link MeasuredSizeKey}, so an estimate cannot pass for
 * a measurement: every reader that asks "was this content measured?" sees
 * a box of other content, and a page that renders the node reports its own.
 * The estimate is still the node's footprint until then.
 */
export function estimatedSizeKey(node: Node): string {
  return `estimate:${measuredSizeKey(node)}`;
}

/** A node's stored renderer-reported box, when it is well formed. */
export function readMeasuredSizeHint(node: Node): MeasuredSizeHint | undefined {
  const hint = (node.data as { measuredSize?: unknown } | undefined)
    ?.measuredSize;
  if (!hint || typeof hint !== 'object') return undefined;
  const { width, height, measuredFor } = hint as Partial<MeasuredSizeHint>;
  return typeof width === 'number' &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === 'number' &&
    Number.isFinite(height) &&
    height > 0 &&
    typeof measuredFor === 'string'
    ? { width, height, measuredFor }
    : undefined;
}
