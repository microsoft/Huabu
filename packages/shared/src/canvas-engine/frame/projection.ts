// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { fitFrameToChildren } from './fit.js';
import { getFrameSizing } from './sizing.js';
import {
  applyStructuredFrameRelayout,
  type DraggedNodeRect,
} from '../autoLayout/gridLayout.js';
import { moveNodeOutOfContainer } from '../container/mutation.js';
import {
  createAbsolutePositionGetter,
  getAncestorIds,
  indexById,
  type NestableNode,
} from '../container/tree.js';
import { getNodeSize } from '../utils/nodeSizes.js';

import type { Edge } from '@xyflow/react';

export interface AffectedFrameProjection {
  nodes: NestableNode[];
  affectedFrameIds: Set<string>;
}

/**
 * Project the final geometry of affected Frames and their ancestor chain.
 *
 * Callers supply a tree whose parent membership already represents the future
 * transaction. Each Frame completes its own layout deepest-first, so mixed
 * free/structured ancestors always consume the final child footprint.
 */
export function projectAffectedFrameGeometry(
  nodes: NestableNode[],
  seedFrameIds: Iterable<string>,
  edges: readonly Edge[] = [],
): AffectedFrameProjection {
  const byId = indexById(nodes);
  const affectedFrameIds = new Set<string>();
  for (const seedId of seedFrameIds) {
    let frameId: string | undefined = seedId;
    while (frameId && !affectedFrameIds.has(frameId)) {
      const frame = byId.get(frameId);
      if (!frame) break;
      affectedFrameIds.add(frameId);
      frameId = frame.parentId;
    }
  }

  if (affectedFrameIds.size === 0) {
    return { nodes, affectedFrameIds };
  }

  const ordered = [...affectedFrameIds]
    .map((id) => ({ id, depth: getAncestorIds(byId, id).length }))
    .sort((a, b) => b.depth - a.depth);
  let projected = nodes;
  for (const { id } of ordered) {
    const structured = applyStructuredFrameRelayout(
      projected,
      [id],
      undefined,
      { edges },
    );
    projected = structured.nodes;
    if (
      !structured.handledFrameIds.has(id) &&
      getFrameSizing(byId.get(id)) === 'hug'
    ) {
      projected = fitFrameToChildren(projected, id);
    }
  }

  return { nodes: projected, affectedFrameIds };
}

/**
 * The canvas a drag is released into, before the dragged nodes land: each of
 * `leavingIds` is taken out of the Frame it is in, at the same place on the
 * canvas, and the Frames they left are laid out without them.
 *
 * The live drop preview and the committed drop both plan from this one
 * snapshot, so a track or a cell means the same thing to each. A Frame that
 * loses the only child of a track renumbers the tracks after it; planned
 * against the tracks as stored, the cursor would name a different one.
 */
export function projectDragDepartures(
  nodes: NestableNode[],
  leavingIds: Iterable<string>,
  edges: readonly Edge[] = [],
): NestableNode[] {
  let projected = nodes;
  const left = new Set<string>();
  for (const id of leavingIds) {
    const parentId = projected.find((node) => node.id === id)?.parentId;
    if (!parentId) continue;
    left.add(parentId);
    projected = moveNodeOutOfContainer(projected, id);
  }
  return left.size === 0
    ? nodes
    : projectAffectedFrameGeometry(projected, left, edges).nodes;
}

/**
 * The rect of each of `ids` local to `frameId`, for the drag planner: where
 * the node is on the canvas in `live`, the tree as it is being dragged,
 * measured from the Frame's origin in `released`
 * ({@link projectDragDepartures}).
 *
 * The node's place is read from `live` on purpose. In `released` a dragged
 * node that stays in a Frame another one left has been laid out with that
 * Frame, so its position there is a slot, not where the user is holding it.
 */
export function draggedRectsInFrame(
  live: NestableNode[],
  released: NestableNode[],
  frameId: string,
  ids: readonly string[],
): DraggedNodeRect[] {
  const liveById = indexById(live);
  const canvasPosition = createAbsolutePositionGetter(liveById);
  const origin = createAbsolutePositionGetter(indexById(released))(frameId);
  if (!origin) return [];
  return ids.flatMap((id) => {
    const node = liveById.get(id);
    const at = canvasPosition(id);
    return node && at
      ? [{ id, x: at.x - origin.x, y: at.y - origin.y, ...getNodeSize(node) }]
      : [];
  });
}
