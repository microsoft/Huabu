// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useMemo, useRef } from 'react';

import { SNAP_THRESHOLD_SCREEN_PX } from '@/config/canvas';
import { buildCandidateIndex, computeSnap } from '@/handler/snap/snapEngine';
import useCanvasStore from '@/store/canvasStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import {
  isImportPlaceholderId,
  useImportPlaceholderStore,
} from '@/store/importPlaceholderStore';

import { useImportPlaceholderNodes } from './importPlaceholderNodes';

import type { SnapIndex } from '@/handler/snap/types';
import type { NestableNode } from '@huabu/shared/canvas-engine';
import type {
  Node,
  NodeChange,
  OnNodeDrag,
  OnNodesChange,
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
 * drags of cards update the card store, everything else reaches the canvas
 * store unchanged, which therefore never sees a card.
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

  // A drag of one card alone snaps to the stored nodes like a node does; a
  // card that travels with nodes follows them and leaves snapping to theirs.
  const soloSnap = useRef<SoloSnap>(null);

  const { onNodesChange, onNodeDragStart, onNodeDrag, onNodeDragStop } = store;

  const handleNodesChange = useCallback<OnNodesChange>(
    (changes) => {
      const forCards: NodeChange[] = [];
      const forStore: NodeChange[] = [];
      for (const change of changes) {
        const isCard = 'id' in change && isImportPlaceholderId(change.id);
        (isCard ? forCards : forStore).push(change);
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
      if (real.length) {
        onNodeDragStart(event, primaryOf(node, real), real);
        return;
      }
      if (dragged.length !== 1) return;
      soloSnap.current = {
        id: dragged[0].id,
        index: buildCandidateIndex(
          useCanvasStore.getState().nodes as NestableNode[],
          new Set(),
          undefined,
        ),
        bypass: 'altKey' in event && event.altKey,
      };
    },
    [onNodeDragStart],
  );

  const handleDrag = useCallback<OnNodeDrag>(
    (event, node, dragged) => {
      const real = dragged.filter((item) => !isImportPlaceholderId(item.id));
      if (real.length) onNodeDrag(event, primaryOf(node, real), real);
    },
    [onNodeDrag],
  );

  const handleDragStop = useCallback<OnNodeDrag>(
    (event, node, dragged) => {
      if (soloSnap.current) {
        soloSnap.current = null;
        useGesturePreviewStore.getState().clearSnapGuides();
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
  index: SnapIndex;
  bypass: boolean;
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
  const zoom = useCanvasStore.getState().rfInstance?.getZoom() ?? 1;
  const result = computeSnap(
    {
      x: change.position.x,
      y: change.position.y,
      w: card.width,
      h: card.height,
    },
    solo.index,
    {
      thresholdFlow: SNAP_THRESHOLD_SCREEN_PX / Math.max(zoom, 0.0001),
      bypass: solo.bypass,
      enableEqualSpacing: true,
    },
  );
  useGesturePreviewStore.getState().setSnapGuides(result.guides);
  solo.last = {
    x: change.position.x + result.deltaX,
    y: change.position.y + result.deltaY,
  };
  return { ...change, position: solo.last };
}
