// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React from 'react';

import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useNodeRowRename } from '../CanvasLayerPanel/useNodeRowRename';

import type { Node } from '@xyflow/react';

interface TopicNodeRowProps {
  node: Node;
  depth: number;
  label: string;
  isSelected: boolean;
  /** A click activates transiently, a double-click keeps the Preview open. */
  onActivate: (node: Node, permanent: boolean) => void;
}

/**
 * A node row of the Topics panel. It behaves like the same node's row in
 * Layers: a click opens a transient Preview, a double-click keeps it, and F2
 * on the focused row renames it.
 */
export const TopicNodeRow = React.memo(
  ({ node, depth, label, isSelected, onActivate }: TopicNodeRowProps) => {
    const rowRename = useNodeRowRename(node);
    return (
      <TreeRowItem
        depth={depth}
        role="treeitem"
        aria-selected={isSelected}
        data-testid={`topic-node-${node.id}`}
        // Focusable by click so F2 reaches the row, without becoming a tab stop.
        tabIndex={-1}
        icon={<LayerNodeIcon node={node} />}
        label={label}
        isSelected={isSelected}
        editable={rowRename.editable}
        onRename={rowRename.rename}
        onClick={() => onActivate(node, false)}
        onDoubleClick={() => onActivate(node, true)}
      />
    );
  },
);
TopicNodeRow.displayName = 'TopicNodeRow';
