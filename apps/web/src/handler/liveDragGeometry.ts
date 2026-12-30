// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createAbsolutePositionGetter,
  getNodeDefaultSize,
  getNodeSize,
  indexById,
  type NestableNode,
} from '@huabu/shared/canvas-engine';

import type { Node } from '@xyflow/react';

type ClientPoint = { clientX: number; clientY: number };

export function getDragPointerPosition(
  event:
    | (Partial<ClientPoint> & {
        touches?: ArrayLike<ClientPoint>;
        changedTouches?: ArrayLike<ClientPoint>;
      })
    | undefined,
): { x: number; y: number } | undefined {
  const point = event?.changedTouches?.[0] ?? event?.touches?.[0] ?? event;
  return typeof point?.clientX === 'number' && typeof point.clientY === 'number'
    ? { x: point.clientX, y: point.clientY }
    : undefined;
}

export function mergeLiveDragGeometry(
  stored: NestableNode,
  live: Node,
): NestableNode {
  const defaults = getNodeDefaultSize(stored.type ?? '');
  const liveSize = getNodeSize(live);
  const storedSize = getNodeSize(stored);
  const width = liveSize.width || storedSize.width || defaults.width || 0;
  const height = liveSize.height || storedSize.height || defaults.height || 0;

  return {
    ...stored,
    position: live.position,
    measured: { ...stored.measured, width, height },
  };
}

export function createDragPositionCompensator(
  liveById: Map<string, NestableNode>,
  projectedNodes: NestableNode[],
) {
  const liveAbs = createAbsolutePositionGetter(liveById);
  const projectedAbs = createAbsolutePositionGetter(indexById(projectedNodes));
  return (node: NestableNode) => {
    if (!node.parentId) return null;
    const from = liveAbs(node.parentId);
    const to = projectedAbs(node.parentId);
    if (!from || !to || (from.x === to.x && from.y === to.y)) return null;

    // The projected layout may reposition even a child that stays inside.
    // Preserve the live pointer displacement, not the projected layout slot.
    return {
      x: node.position.x + (from.x - to.x),
      y: node.position.y + (from.y - to.y),
    };
  };
}
