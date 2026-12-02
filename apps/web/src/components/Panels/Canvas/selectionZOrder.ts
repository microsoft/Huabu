// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  assignNodeZIndices,
  getDescendantIdsOf,
} from '@huabu/shared/canvas-engine';

import type { CanvasTool } from './canvasInputPolicy';
import type { PendingNodeType } from '@/store/toolStore';
import type { NestableNode } from '@huabu/shared/canvas-engine';
import type { CSSProperties } from 'react';

export function canvasNodeZOrder(
  nodes: NestableNode[],
  tool: CanvasTool,
  pendingNodeType: PendingNodeType,
): ReadonlyMap<string, number> {
  return selectionZOrder(nodes, assignNodeZIndices(nodes), {
    elevateSelectedNode: tool !== 'lasso' && pendingNodeType !== 'sketch',
  });
}

/**
 * Presentation-only elevation over assignNodeZIndices; never reorder source
 * nodes. What is raised above everything else, each with its descendants:
 *
 * - while nodes are being dragged, every dragged node. They are on their way
 *   somewhere, often into a Frame that stands above them, and have to stay
 *   visible over it until the release gives them their place;
 * - otherwise the sole selected node. Several selected nodes at rest keep
 *   their own layers.
 */
export function selectionZOrder(
  nodes: NestableNode[],
  baseZ: ReadonlyMap<string, number>,
  options: { elevateSelectedNode?: boolean } = {},
): ReadonlyMap<string, number> {
  if (options.elevateSelectedNode === false) return baseZ;
  const raised = nodes.filter((node) => node.dragging);
  if (raised.length === 0) {
    const selected = nodes.filter((node) => node.selected);
    if (selected.length !== 1) return baseZ;
    raised.push(selected[0]);
  }

  // Use the same normalized forest as the canonical container helpers.
  // A Frame's descendants must stay above its raised background. Raising a
  // child raises only that subtree, never its ancestors or sibling branches.
  // One offset for all of them keeps the raised nodes in their own order.
  // One pass over the scene for all of them: this runs on every drag tick.
  const raisedIds = raised.map((node) => node.id);
  const elevatedIds = new Set([
    ...raisedIds,
    ...getDescendantIdsOf(nodes, raisedIds),
  ]);
  let offset = 0;
  for (const z of baseZ.values()) offset = Math.max(offset, z + 1);
  const result = new Map(baseZ);
  for (const id of elevatedIds) {
    result.set(id, (baseZ.get(id) ?? 0) + offset);
  }
  return result;
}

const stylesWithoutZIndex = new WeakMap<CSSProperties, CSSProperties>();

/** React Flow spreads style AFTER internals.z; leave the root prop authoritative. */
export function withoutNodeStyleZIndex(
  style: CSSProperties | undefined,
): CSSProperties | undefined {
  if (!style || !('zIndex' in style)) return style;
  const cached = stylesWithoutZIndex.get(style);
  if (cached) return cached;
  const { zIndex: _zIndex, ...rest } = style;
  stylesWithoutZIndex.set(style, rest);
  return rest;
}
