// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useMemo, useRef } from 'react';

import { SNAP_THRESHOLD_SCREEN_PX } from '@/config/canvas';
import {
  beginSnapSession,
  computeSnapForRect,
  endSnapSession,
} from '@/handler/snap/snapSession';
import useCanvasStore from '@/store/canvasStore';
import {
  isImportPlaceholderId,
  useImportPlaceholderStore,
} from '@/store/importPlaceholderStore';

import { useImportPlaceholderNodes } from './importPlaceholderNodes';

import type { NestableNode } from '@huabu/shared/canvas-engine';
import type {
  Node,
  NodeChange,
  OnNodeDrag,
  OnNodesChange,
  XYPosition,
} from '@xyflow/react';

interface StoreHandlers {
  onNodesChange: OnNodesChange;
  onNodeDragStart: OnNodeDrag;
  onNodeDrag: OnNodeDrag;
  onNodeDragStop: OnNodeDrag;
}

/**
 * Lets upload cards take part in React Flow next to the stored nodes.
 *
 * React Flow receives the cards as nodes, so a click, a Ctrl/Cmd click and a
 * drag (alone or together with selected nodes) go through the same code as
 * for any node. What React Flow reports back is split here: changes and
 * drags of cards update the card store. Stored nodes go to the canvas store
 * in its own coordinate system, without any previewed Frame displacement.
 */
export function useImportPlaceholderFlow<T extends Node>(
  canvasId: string | undefined,
  nodes: T[],
  isNotMouse: boolean,
  store: StoreHandlers,
) {
  const cards = useImportPlaceholderNodes(canvasId, isNotMouse);
  const flowNodes = useMemo(
    () => (cards.length ? [...nodes, ...(cards as unknown as T[])] : nodes),
    [nodes, cards],
  );

  // A drag of one card alone opens the snap session a node drag opens, with
  // the card as its only member: it snaps to the stored nodes, Alt toggles
  // snapping while it lasts, and a second finger cannot take the canvas
  // over. A card that travels with nodes joins their session instead.
  const soloSnap = useRef<SoloSnap>(null);
  const childDrags = useRef(new Map<string, ChildDrag>());
  useEffect(
    () => () => {
      if (soloSnap.current) endSnapSession();
    },
    [],
  );

  const { onNodesChange, onNodeDragStart, onNodeDrag, onNodeDragStop } = store;

  const handleNodesChange = useCallback<OnNodesChange>(
    (changes) => {
      const forCards: NodeChange[] = [];
      const forStore: NodeChange[] = [];
      for (const change of changes) {
        const isCard = 'id' in change && isImportPlaceholderId(change.id);
        if (isCard) forCards.push(change);
        else forStore.push(rebaseChildDrag(change, childDrags.current));
      }
      // Selecting a card deselects the nodes through React Flow's own
      // changes; an empty batch would only cost the store a render.
      if (forStore.length) onNodesChange(forStore);
      if (!forCards.length) return;
      const solo = soloSnap.current;
      // The store has just snapped the nodes of this batch; a card dragged
      // with them takes the same correction so the group keeps its shape.
      const shift = solo ? null : nodeSnapShift(forStore);
      useImportPlaceholderStore.getState().applyNodeChanges(
        forCards.map((change) =>
          solo
            ? snapCardChange(change, solo)
            : shift && change.type === 'position' && change.position
              ? {
                  ...change,
                  position: {
                    x: change.position.x + shift.x,
                    y: change.position.y + shift.y,
                  },
                }
              : change,
        ),
      );
    },
    [onNodesChange],
  );

  const handleDragStart = useCallback<OnNodeDrag>(
    (event, node, dragged) => {
      const real = dragged.filter((item) => !isImportPlaceholderId(item.id));
      childDrags.current.clear();
      if (real.length) {
        const { rfInstance } = useCanvasStore.getState();
        for (const item of real) {
          if (!item.parentId) continue;
          const origin = rfInstance?.getInternalNode(item.parentId)?.internals
            .positionAbsolute;
          if (origin)
            childDrags.current.set(item.id, {
              parentId: item.parentId,
              start: { ...origin },
            });
        }
        onNodeDragStart(event, primaryOf(node, real), real);
        return;
      }
      if (dragged.length !== 1) return;
      soloSnap.current = { id: dragged[0].id };
      beginSnapSession({
        nodes: useCanvasStore.getState().nodes as NestableNode[],
        gestureIds: new Set([dragged[0].id]),
        altPressed: 'altKey' in event && event.altKey,
      });
    },
    [onNodeDragStart],
  );

  const handleDrag = useCallback<OnNodeDrag>(
    (event, node, dragged) => {
      const real = dragged.filter((item) => !isImportPlaceholderId(item.id));
      if (!real.length) return;
      // The preview callback receives the same raw coordinates as the change.
      const rebase = (item: Node) => {
        const position = childDrags.current.get(item.id)?.last;
        return position ? { ...item, position } : item;
      };
      const primary = primaryOf(node, real);
      if (childDrags.current.size)
        onNodeDrag(event, rebase(primary), real.map(rebase));
      else onNodeDrag(event, primary, real);
    },
    [onNodeDrag],
  );

  const handleDragStop = useCallback<OnNodeDrag>(
    (event, node, dragged) => {
      childDrags.current.clear();
      if (soloSnap.current) {
        soloSnap.current = null;
        endSnapSession();
      }
      const real = dragged.filter((item) => !isImportPlaceholderId(item.id));
      if (real.length) onNodeDragStop(event, primaryOf(node, real), real);
    },
    [onNodeDragStop],
  );

  return {
    nodes: flowNodes,
    onNodesChange: handleNodesChange,
    onNodeDragStart: handleDragStart,
    onNodeDrag: handleDrag,
    onNodeDragStop: handleDragStop,
  };
}

/**
 * The node the store should treat as the one under the pointer. React Flow
 * passes it as its own object, not as an element of the dragged list, so it
 * is told apart by id; when the pointer holds a card, a dragged node stands
 * in for it.
 */
const primaryOf = (node: Node, real: Node[]) =>
  isImportPlaceholderId(node.id) ? real[0] : node;

interface ChildDrag {
  parentId: string;
  start: XYPosition;
  last?: XYPosition;
}

/** XYFlow subtracts the rendered parent origin, while the store and snap
 * session still use the origin from before the Frame fit preview. */
function rebaseChildDrag(
  change: NodeChange,
  drags: ReadonlyMap<string, ChildDrag>,
): NodeChange {
  if (
    change.type !== 'position' ||
    !change.position ||
    change.dragging === undefined
  )
    return change;
  const drag = drags.get(change.id);
  if (!drag) return change;

  // Release replays the last move, not a fresh sample against the new preview.
  if (change.dragging) {
    const origin = useCanvasStore
      .getState()
      .rfInstance?.getInternalNode(drag.parentId)?.internals.positionAbsolute;
    drag.last =
      origin && (origin.x !== drag.start.x || origin.y !== drag.start.y)
        ? {
            x: change.position.x + (origin.x - drag.start.x),
            y: change.position.y + (origin.y - drag.start.y),
          }
        : undefined;
  }
  return drag.last ? { ...change, position: drag.last } : change;
}

/**
 * How far the store moved a dragged node from where React Flow put it, which
 * is the snap correction of this tick. Anything larger than a snap can be is
 * some other adjustment and is not carried over to a card.
 */
function nodeSnapShift(changes: NodeChange[]): { x: number; y: number } | null {
  const moved = changes.find(
    (change) => change.type === 'position' && change.position,
  );
  if (moved?.type !== 'position' || !moved.position) return null;
  const { nodes, rfInstance } = useCanvasStore.getState();
  const node = nodes.find((item) => item.id === moved.id);
  if (!node) return null;
  const x = node.position.x - moved.position.x;
  const y = node.position.y - moved.position.y;
  const limit =
    SNAP_THRESHOLD_SCREEN_PX / Math.max(rfInstance?.getZoom() ?? 1, 0.0001) + 1;
  return (x || y) && Math.abs(x) <= limit && Math.abs(y) <= limit
    ? { x, y }
    : null;
}

interface SoloSnap {
  id: string;
  /** Where the last drag tick left the card after snapping. */
  last?: { x: number; y: number };
}

/** Move a dragged card onto the alignment a node would snap to. */
function snapCardChange(change: NodeChange, solo: SoloSnap): NodeChange {
  if (change.type !== 'position' || change.id !== solo.id || !change.position)
    return change;
  // The release reports the raw pointer position once more; the card stays
  // where the last tick snapped it, as a node does.
  if (!change.dragging)
    return solo.last ? { ...change, position: solo.last } : change;
  const card = useImportPlaceholderStore
    .getState()
    .placeholders.find((item) => item.id === solo.id);
  if (!card) return change;
  const result = computeSnapForRect(
    {
      x: change.position.x,
      y: change.position.y,
      w: card.width,
      h: card.height,
    },
    { x: 'both', y: 'both' },
    useCanvasStore.getState().rfInstance?.getZoom() ?? 1,
  );
  solo.last = {
    x: change.position.x + result.deltaX,
    y: change.position.y + result.deltaY,
  };
  return { ...change, position: solo.last };
}
