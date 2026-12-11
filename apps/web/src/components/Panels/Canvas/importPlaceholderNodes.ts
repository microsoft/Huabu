// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useMemo, useRef } from 'react';

import {
  IMPORT_PLACEHOLDER_NODE_TYPE,
  useImportPlaceholderStore,
  type ImportPlaceholder,
} from '@/store/importPlaceholderStore';

import { resolveNodeDraggable } from './canvasInputPolicy';

import type { Node } from '@xyflow/react';

export type ImportPlaceholderNodeType = Node<
  ImportPlaceholder,
  typeof IMPORT_PLACEHOLDER_NODE_TYPE
>;

/** Above every node, so a card dropped onto a frame is not hidden by it. */
const PLACEHOLDER_Z_INDEX = 2_000_000_000;

/**
 * The cards of a Space as React Flow nodes. A card keeps its node object
 * until the card itself changes, so React Flow's per-node memo holds.
 */
export function useImportPlaceholderNodes(
  canvasId: string | undefined,
  /** Touch and pen drag a node only once it is selected; so does a card. */
  isNotMouse = false,
): ImportPlaceholderNodeType[] {
  const placeholders = useImportPlaceholderStore((s) => s.placeholders);
  const cache = useRef({
    isNotMouse,
    nodes: new WeakMap<ImportPlaceholder, ImportPlaceholderNodeType>(),
  });
  return useMemo(() => {
    if (cache.current.isNotMouse !== isNotMouse)
      cache.current = { isNotMouse, nodes: new WeakMap() };
    const cached = cache.current.nodes;
    const nodes: ImportPlaceholderNodeType[] = [];
    for (const item of placeholders) {
      if (item.canvasId !== canvasId) continue;
      let node = cached.get(item);
      if (!node) {
        node = {
          id: item.id,
          type: IMPORT_PLACEHOLDER_NODE_TYPE,
          position: { x: item.x, y: item.y },
          width: item.width,
          height: item.height,
          measured: { width: item.width, height: item.height },
          selected: Boolean(item.selected),
          dragging: Boolean(item.dragging),
          draggable: resolveNodeDraggable(true, item.selected, isNotMouse),
          zIndex: PLACEHOLDER_Z_INDEX,
          connectable: false,
          deletable: false,
          data: item,
        };
        cached.set(item, node);
      }
      nodes.push(node);
    }
    return nodes.length ? nodes : NO_CARDS;
  }, [placeholders, canvasId, isNotMouse]);
}

const NO_CARDS: ImportPlaceholderNodeType[] = [];
