// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useInternalNode, useStore, useViewport } from '@xyflow/react';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  getAbsolutePosition,
  isAlwaysAutoHeightNodeType,
  type NestableNode,
} from '@huabu/shared/canvas-engine';

import useCanvasStore from '@/store/canvasStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import {
  blendedMarkRect,
  easeToward,
  useNodeCollapseStore,
} from '@/store/nodeCollapseStore';

import { applyNodeGeometryPreviews } from './applyNodeGeometryPreview';
import { useImportPlaceholderNodes } from './importPlaceholderNodes';
import { SelectionOutline } from './selectionChrome/SelectionOutline';
import { useRenderedNodeGeometry } from './useRenderedNodeGeometry';
import { selectionOutlineRadius } from '../../Nodes/design/nodeSelectionGeometry';

export { selectionOutlineRadius } from '../../Nodes/design/nodeSelectionGeometry';

import type { CanvasNode } from '@/components/Nodes/types';
import type { InternalNode } from '@xyflow/react';

export function selectOutlinedNodes(
  nodes: readonly CanvasNode[],
  hoveredNodeId: string | null = null,
): CanvasNode[] {
  return nodes.filter(
    (node) =>
      node.selected ||
      node.dragging ||
      (!node.hidden && node.id === hoveredNodeId),
  );
}

export function selectionOutlineSize(
  node: CanvasNode,
  internalNode: Pick<InternalNode, 'measured'> | undefined,
): { width: number; height: number } {
  const styleWidth = node.style?.width;
  const styleHeight = node.style?.height;
  const contentOwnsHeight = isAlwaysAutoHeightNodeType(node.type ?? '');
  return {
    width:
      (typeof styleWidth === 'number' ? styleWidth : undefined) ??
      internalNode?.measured.width ??
      node.measured?.width ??
      200,
    height:
      (!contentOwnsHeight && typeof styleHeight === 'number'
        ? styleHeight
        : undefined) ??
      internalNode?.measured.height ??
      node.measured?.height ??
      100,
  };
}

interface SelectionOutlineForNodeProps {
  node: CanvasNode;
  previewNodes: CanvasNode[];
  domNode: HTMLDivElement;
  zoom: number;
  viewportX: number;
  viewportY: number;
  hoveredOnly: boolean;
}

function SelectionOutlineForNode({
  node,
  previewNodes,
  domNode,
  zoom,
  viewportX,
  viewportY,
  hoveredOnly,
}: SelectionOutlineForNodeProps) {
  const internalNode = useInternalNode(node.id);
  const internalPosition = internalNode?.internals.positionAbsolute;
  const internalWidth =
    (internalNode?.style?.width as number | undefined) ??
    internalNode?.measured.width ??
    0;
  const internalHeight =
    (internalNode?.style?.height as number | undefined) ??
    internalNode?.measured.height ??
    0;
  const { geometry: renderedGeometry } = useRenderedNodeGeometry(
    node.id,
    domNode,
    internalNode?.resizing === true,
    {
      nodeX: internalPosition?.x ?? node.position.x,
      nodeY: internalPosition?.y ?? node.position.y,
      nodeWidth: internalWidth,
      nodeHeight: internalHeight,
      viewportX,
      viewportY,
      zoom,
    },
  );
  const hasGeometryPreview = useGesturePreviewStore((state) =>
    state.nodeGeometryPreviews?.has(node.id),
  );
  const hasStructuredDrop = useGesturePreviewStore(
    (state) => state.structuredDropPreview?.nodeId === node.id,
  );
  const mark = useNodeCollapseStore((state) => state.marks[node.id]);
  const abs = hasGeometryPreview
    ? (getAbsolutePosition(previewNodes as NestableNode[], node.id) ??
      node.position)
    : (internalPosition ?? node.position);
  const fallbackSize = selectionOutlineSize(node, internalNode);
  const { width, height } = renderedGeometry ?? fallbackSize;
  const footprint = { x: abs.x, y: abs.y, width, height };
  const rect = mark ? blendedMarkRect(mark) : footprint;
  const renderedRect =
    renderedGeometry && !mark
      ? renderedGeometry
      : {
          x: rect.x * zoom + viewportX,
          y: rect.y * zoom + viewportY,
          width: rect.width * zoom,
          height: rect.height * zoom,
          radius: selectionOutlineRadius(node.type, width, height, zoom) * zoom,
        };
  const shellRadius = renderedRect.radius;

  if (internalNode?.domAttributes?.inert) return null;
  return (
    <SelectionOutline
      data-canvas-grounding-exclude
      data-node-selection-outline={hoveredOnly ? undefined : node.id}
      data-node-hover-outline={hoveredOnly ? node.id : undefined}
      className={`pointer-events-none absolute z-998 ${
        node.dragging && hasStructuredDrop && !mark
          ? 'opacity-35'
          : hoveredOnly
            ? 'opacity-50'
            : ''
      }`}
      rect={{
        x: renderedRect.x,
        y: renderedRect.y,
        width: renderedRect.width,
        height: renderedRect.height,
      }}
      variant={mark ? 'offset' : 'solid'}
      outlineOffset={mark ? easeToward(0, 2, mark.progress) : 0}
      radius={
        mark
          ? easeToward(shellRadius, renderedRect.width / 2, mark.progress)
          : shellRadius
      }
    />
  );
}

/**
 * Per-node selection outlines, rendered above all canvas content.
 *
 * Huabu runs `<ReactFlow elevateNodesOnSelect={false}>` so a node's
 * z-order does not change when it is selected (design-tool style: selection is
 * a HUD layer, not a re-stacking gesture). To keep the selection still
 * legible when the selected node sits behind another, this component
 * draws each selected node's outline as a screen-space overlay portalled
 * into the `.react-flow` container — same trick `MultiSelectResizer` uses
 * for the bounding-box outline.
 *
 * Visual contract:
 *  - Solid `--color-info`; structured card drags soften it while the footprint marks the destination.
 *  - `border-radius` uses the node shell's responsive size policy and scales
 *    with `zoom`, so the outline tracks the rendered corners at any view scale.
 *  - `pointer-events: none` — purely cosmetic; pointer hit-testing still
 *    targets the underlying node DOM (so a covered selected node remains
 *    un-clickable through the covering node, matching common design tools).
 *
 * Multi-select bounding-box + corner handles continue to come from
 * `MultiSelectResizer`; this component draws the individual node
 * outlines on top of it.
 */
export const SelectionOutlines = () => {
  const nodes = useCanvasStore((s) => s.nodes);
  const canvasId = useCanvasStore((s) => s.canvasId);
  const nodeGeometryPreviews = useGesturePreviewStore(
    (state) => state.nodeGeometryPreviews,
  );
  const { zoom, x: vpX, y: vpY } = useViewport();
  const domNode = useStore((s) => s.domNode);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  useEffect(() => {
    if (!domNode) return;
    let current: string | null = null;
    const update = (target: EventTarget | null) => {
      const element =
        target instanceof Element && domNode.contains(target) ? target : null;
      const owner = element?.closest<HTMLElement>(
        '[data-takeover-node], [data-frame-region-owner], .react-flow__node[data-id]',
      );
      const next =
        owner?.dataset.takeoverNode ??
        owner?.dataset.frameRegionOwner ??
        owner?.dataset.id ??
        null;
      if (next === current) return;
      current = next;
      setHoveredNodeId(next);
    };
    const move = (event: PointerEvent) =>
      update(
        event.pointerType === 'mouse' && event.buttons === 0
          ? event.target
          : null,
      );
    const leave = (event: PointerEvent) =>
      update(
        event.pointerType === 'mouse' && event.buttons === 0
          ? event.relatedTarget
          : null,
      );
    const clear = () => update(null);
    domNode.addEventListener('pointerover', move, true);
    domNode.addEventListener('pointermove', move, true);
    domNode.addEventListener('pointerout', leave, true);
    domNode.addEventListener('pointerdown', clear, true);
    domNode.addEventListener('pointercancel', clear, true);
    domNode.addEventListener('pointerleave', clear);
    window.addEventListener('blur', clear);
    return () => {
      domNode.removeEventListener('pointerover', move, true);
      domNode.removeEventListener('pointermove', move, true);
      domNode.removeEventListener('pointerout', leave, true);
      domNode.removeEventListener('pointerdown', clear, true);
      domNode.removeEventListener('pointercancel', clear, true);
      domNode.removeEventListener('pointerleave', clear);
      window.removeEventListener('blur', clear);
    };
  }, [domNode]);
  const previewNodes = useMemo(
    () =>
      applyNodeGeometryPreviews(nodes as CanvasNode[], nodeGeometryPreviews),
    [nodeGeometryPreviews, nodes],
  );
  // Upload cards are React Flow nodes outside the store; they get the same
  // selected, dragging and hover outline as any node.
  const cards = useImportPlaceholderNodes(canvasId);
  const outlinedNodes = useMemo(
    () =>
      selectOutlinedNodes(
        cards.length
          ? [...previewNodes, ...(cards as unknown as CanvasNode[])]
          : previewNodes,
        hoveredNodeId,
      ),
    [previewNodes, cards, hoveredNodeId],
  );

  if (outlinedNodes.length === 0 || !domNode) return null;

  const outlines = outlinedNodes.map((node) => (
    <SelectionOutlineForNode
      key={node.id}
      node={node}
      previewNodes={previewNodes}
      domNode={domNode}
      zoom={zoom}
      viewportX={vpX}
      viewportY={vpY}
      hoveredOnly={!node.selected && !node.dragging}
    />
  ));

  return createPortal(<>{outlines}</>, domNode);
};
