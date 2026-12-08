// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React from 'react';

import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useMissingFileLabel } from '../CanvasLayerPanel/useMissingFileLabel';
import { useNodeRowMenu } from '../CanvasLayerPanel/useNodeRowMenu';
import { useNodeRowRename } from '../CanvasLayerPanel/useNodeRowRename';

import type { Node } from '@xyflow/react';

interface TopicNodeRowProps {
  node: Node;
  depth: number;
  label: string;
  isSelected: boolean;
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
 * Layers: a click opens a transient Preview, a double-click keeps it, and F2
 * on the focused row renames it.
 */
export const TopicNodeRow = React.memo(
  ({
    node,
    depth,
    label,
    isSelected,
    onActivate,
    onModifierSelect,
    rowId,
    tabIndex,
    onRowFocus,
    onRowKeyDown,
  }: TopicNodeRowProps) => {
    const rowRename = useNodeRowRename(node);
    const missingFileLabel = useMissingFileLabel(node.data);
    const menu = useNodeRowMenu(node, {
      label,
      canRename: rowRename.editable,
    });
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
        onKeyDown={(event) => {
          if (!menu.handleKeyDown(event)) onRowKeyDown(rowId, event);
        }}
        {...menu.rowProps}
        trailing={menu.trailing}
        renameRequest={menu.renameRequest}
        icon={<LayerNodeIcon node={node} />}
        label={label}
        isSelected={isSelected}
        missingFileLabel={missingFileLabel}
        editable={rowRename.editable}
        onRename={rowRename.rename}
        onClick={(event) => {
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
