// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React from 'react';

import { writeChatNodesDragData } from '@/utils/io/chatNodeDrop';

import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useMissingFileLabel } from '../CanvasLayerPanel/useMissingFileLabel';
import { useNodeRowRename } from '../CanvasLayerPanel/useNodeRowRename';
import {
  BatchNodeActionMenuItems,
  NodeActionMenuItems,
} from '../NodeActionMenuItems';

import type { Node } from '@xyflow/react';

interface TopicNodeRowProps {
  node: Node;
  canvasId: string;
  canWrite: boolean;
  depth: number;
  label: string;
  isSelected: boolean;
  isBatchSelected: boolean;
  getBatchNodeIds: () => string[];
  onClearBatchSelection: () => void;
  onMenuOpenChange: (nodeId: string, open: boolean) => void;
  /** A click activates transiently, a double-click keeps the Preview open. */
  onActivate: (node: Node, permanent: boolean) => void;
  /** Cmd/Ctrl- or Shift-click selects (toggle or range) instead of opening. */
  onModifierSelect: (node: Node, event: React.MouseEvent) => void;
  /** Keyboard navigation: this row's id, tab stop, and key/focus handlers. */
  rowId: string;
  tabIndex: 0 | -1;
  onRowFocus: (rowId: string) => void;
  onRowKeyDown: (rowId: string, event: React.KeyboardEvent) => void;
}

/**
 * A node row of the Topics panel. It behaves like the same node's row in
 * Layers: a click opens a transient Preview, a double-click keeps it, F2 on
 * the focused row renames it, and right-click / "..." opens the shared node or
 * batch action menu.
 */
export const TopicNodeRow = React.memo(
  ({
    node,
    canvasId,
    canWrite,
    depth,
    label,
    isSelected,
    isBatchSelected,
    getBatchNodeIds,
    onClearBatchSelection,
    onMenuOpenChange,
    onActivate,
    onModifierSelect,
    rowId,
    tabIndex,
    onRowFocus,
    onRowKeyDown,
  }: TopicNodeRowProps) => {
    const rowRename = useNodeRowRename(node);
    const canInlineRename = canWrite && rowRename.editable;
    const missingFileLabel = useMissingFileLabel(node.data);
    return (
      <TreeRowItem
        depth={depth}
        role="treeitem"
        aria-selected={isSelected}
        data-testid={`topic-node-${node.id}`}
        data-topic-row-id={rowId}
        // One row is the tab stop; the others take focus by click or arrow key.
        tabIndex={tabIndex}
        onFocus={() => onRowFocus(rowId)}
        onKeyDown={(event) => onRowKeyDown(rowId, event)}
        icon={<LayerNodeIcon node={node} />}
        label={label}
        isSelected={isSelected}
        missingFileLabel={missingFileLabel}
        draggable={Boolean(canvasId)}
        onDragStart={(event) => {
          if (!canvasId) return;
          const dragIds = isBatchSelected ? getBatchNodeIds() : [node.id];
          writeChatNodesDragData(event.dataTransfer, {
            canvasId,
            nodeIds: dragIds,
          });
        }}
        editable={canInlineRename}
        onRename={rowRename.rename}
        onMenuOpenChange={(open) => onMenuOpenChange(node.id, open)}
        renderMenuItems={
          isBatchSelected
            ? canWrite && canvasId
              ? ({ closeMenu, anchorElement }) => (
                  <BatchNodeActionMenuItems
                    nodeIds={getBatchNodeIds()}
                    canvasId={canvasId}
                    canWrite={canWrite}
                    anchorElement={anchorElement}
                    onSelectAction={closeMenu}
                    onAfterDelete={onClearBatchSelection}
                  />
                )
              : undefined
            : canvasId
              ? ({ closeMenu, anchorElement, startRename }) => (
                  <NodeActionMenuItems
                    node={node}
                    canvasId={canvasId}
                    canWrite={canWrite}
                    surface="sidebar"
                    anchorElement={anchorElement}
                    onRequestRename={canInlineRename ? startRename : undefined}
                    onSelectAction={closeMenu}
                  />
                )
              : undefined
        }
        onClick={(event) => {
          event.stopPropagation();
          if (event.shiftKey || event.metaKey || event.ctrlKey) {
            onModifierSelect(node, event);
          } else {
            onActivate(node, false);
          }
        }}
        onDoubleClick={() => onActivate(node, true)}
      />
    );
  },
);
TopicNodeRow.displayName = 'TopicNodeRow';
