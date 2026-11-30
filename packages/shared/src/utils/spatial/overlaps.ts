// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// ── Overlap report ───────────────────────────────────────────────
//
// Which of the nodes a write placed now cover another node. Told to the
// writer with its result, so that seeing an overlap does not depend on
// the writer remembering to look.

import type { Rect } from './geometry.js';
import type { SpatialNode } from './proximity.js';

/** A node together with the nodes it now covers. */
export interface NodeOverlap {
  nodeId: string;
  label?: string;
  overlaps: Array<{ nodeId: string; label?: string }>;
}

export interface NodeOverlapReport {
  overlaps: NodeOverlap[];
  /** The report was cut at a cap: more nodes overlap than are listed. */
  truncated: boolean;
}

/** Placed nodes reported at most. */
export const NODE_OVERLAP_MAX_NODES = 20;
/** Covered nodes listed at most for one placed node. */
export const NODE_OVERLAP_MAX_PER_NODE = 5;

/**
 * Stored geometry carries sub-pixel residue from alignment and frame
 * fitting, so two nodes laid edge to edge can intersect by a fraction of
 * a pixel. Less than this in either direction is contact, not overlap.
 */
const MIN_OVERLAP_PX = 1;

/** Ink drawn over other nodes on purpose. */
const LAYERED_TYPES: ReadonlySet<string> = new Set(['sketch']);

function overlapsBy(a: Rect, b: Rect, min: number): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width >= min && height >= min;
}

/**
 * The overlaps among `nodes` that involve a node in `placedIds`.
 *
 * Only siblings are compared: a Frame contains its children, and a node
 * lying across a Frame it does not belong to overlaps that Frame, which is
 * its sibling. A pair is listed once, under the placed node that comes
 * first in `nodes`. Two nodes outside `placedIds` are never reported, so a
 * stack the writer did not touch is left alone.
 */
export function findNodeOverlaps(
  nodes: readonly SpatialNode[],
  placedIds: ReadonlySet<string>,
): NodeOverlapReport {
  const comparable = nodes.filter(
    (node) => !(node.type && LAYERED_TYPES.has(node.type)),
  );
  const siblings = new Map<string | null, SpatialNode[]>();
  for (const node of comparable) {
    const parent = node.parentId ?? null;
    const group = siblings.get(parent);
    if (group) group.push(node);
    else siblings.set(parent, [node]);
  }

  const overlaps: NodeOverlap[] = [];
  const listed = new Set<string>();
  let truncated = false;

  for (const node of comparable) {
    if (!placedIds.has(node.id)) continue;
    const covered: NodeOverlap['overlaps'] = [];
    for (const other of siblings.get(node.parentId ?? null) ?? []) {
      if (other.id === node.id) continue;
      // Already listed from the other side.
      if (listed.has(other.id)) continue;
      if (!overlapsBy(node.rect, other.rect, MIN_OVERLAP_PX)) continue;
      if (covered.length === NODE_OVERLAP_MAX_PER_NODE) {
        truncated = true;
        break;
      }
      covered.push({
        nodeId: other.id,
        ...(other.label ? { label: other.label } : {}),
      });
    }
    listed.add(node.id);
    if (covered.length === 0) continue;
    if (overlaps.length === NODE_OVERLAP_MAX_NODES) {
      truncated = true;
      break;
    }
    overlaps.push({
      nodeId: node.id,
      ...(node.label ? { label: node.label } : {}),
      overlaps: covered,
    });
  }

  return { overlaps, truncated };
}
