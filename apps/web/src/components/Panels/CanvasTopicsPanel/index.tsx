// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FolderTree, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { computeTopicClusters, type TopicCluster } from '@huabu/shared';

import { hasNodePreview } from '@/components/Nodes/previews';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import {
  selectActiveNodeId,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';
import { isMobileViewport } from '@/utils/spaceRoute';

import { EmptyState } from '../../Common/EmptyState';
import { toast } from '../../Common/Toast';
import { CanvasSearchInput } from '../CanvasLayerPanel/CanvasSearchInput';
import { CanvasSearchResults } from '../CanvasLayerPanel/CanvasSearchResults';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { SidebarPanel } from '../SidebarPanel';

import type { Node } from '@xyflow/react';

interface CanvasTopicsPanelProps {
  isCollapsed?: boolean;
  isContentMounted?: boolean;
  onToggle?: () => void;
}

export const CanvasTopicsPanel: React.FC<CanvasTopicsPanelProps> = ({
  isCollapsed,
  isContentMounted = true,
  onToggle,
}) => {
  const { t } = useTranslation();
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const selectNodes = useCanvasStore((s) => s.selectNodes);
  const rfInstance = useCanvasStore((s) => s.rfInstance);
  const canvasWrapper = useCanvasStore((s) => s.canvasWrapper);
  const activePreviewNodeId = usePreviewWorkspaceStore(selectActiveNodeId);
  const isSearchActive = useSearchStore((s) => s.query.length > 0);

  const [collapsedSectionIds, setCollapsedSectionIds] = useState<Set<string>>(
    () => new Set(),
  );

  const nodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const snapshot = useMemo(() => {
    if (!isContentMounted) {
      return {
        clusters: [] as TopicCluster[],
        standaloneAgentIds: [] as string[],
        unclusteredNodeIds: [] as string[],
      };
    }
    return computeTopicClusters(nodes, edges);
  }, [edges, isContentMounted, nodes]);

  const toggleSection = useCallback((sectionId: string) => {
    setCollapsedSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  }, []);

  const getNodeLabel = useCallback(
    (node: Node): string => {
      const raw =
        typeof node.data.label === 'string' ? node.data.label.trim() : '';
      return raw || t('topics.untitled');
    },
    [t],
  );

  const activateNode = useCallback(
    (node: Node, permanent: boolean) => {
      selectNodes([node.id], false);
      if (rfInstance && canvasWrapper) {
        revealNodesOnCanvas(rfInstance, canvasWrapper, [node.id]);
      }

      if (node.type === 'question') {
        const threadId = node.data.threadId;
        if (typeof threadId === 'string' && threadId) {
          const tabId = openPreviewNode(node.id, {
            transient: !permanent,
            userInitiated: true,
          });
          if (tabId) {
            usePreviewWorkspaceStore
              .getState()
              .requestChatOpen(tabId, 'bottom');
          }
        } else {
          toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
        }
      } else if (hasNodePreview(node.type ?? '')) {
        openPreviewNode(node.id, {
          transient: !permanent,
          userInitiated: true,
        });
      } else if (rfInstance) {
        toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
      }

      const panel = usePanelStore.getState();
      if (panel.isPreviewFullscreen && isMobileViewport()) {
        panel.setLeftCollapsed(true);
      }
    },
    [canvasWrapper, nodes, rfInstance, selectNodes, t],
  );

  const renderNodeRow = useCallback(
    (nodeId: string, depth: number) => {
      const node = nodeById.get(nodeId);
      if (!node) return null;
      const isSelected = Boolean(
        node.selected || activePreviewNodeId === node.id,
      );
      return (
        <TreeRowItem
          key={node.id}
          depth={depth}
          role="treeitem"
          aria-selected={isSelected}
          data-testid={`topic-node-${node.id}`}
          icon={<LayerNodeIcon node={node} />}
          label={getNodeLabel(node)}
          isSelected={isSelected}
          onClick={() => activateNode(node, false)}
          onDoubleClick={() => activateNode(node, true)}
        />
      );
    },
    [activateNode, activePreviewNodeId, getNodeLabel, nodeById],
  );

  const renderSection = useCallback(
    (sectionId: string, title: string, nodeIds: string[]) => {
      if (nodeIds.length === 0) return null;
      const isSectionCollapsed = collapsedSectionIds.has(sectionId);
      return (
        <div
          key={sectionId}
          className="mb-1"
          data-testid={`topic-section-${sectionId}`}
        >
          <TreeRowItem
            depth={0}
            role="treeitem"
            aria-expanded={!isSectionCollapsed}
            icon={<FolderTree size={14} className="h-3.5! w-3.5!" />}
            label={`${title} (${nodeIds.length})`}
            isCollapsible
            isCollapsed={isSectionCollapsed}
            onToggleCollapse={() => toggleSection(sectionId)}
            onClick={() => toggleSection(sectionId)}
          />
          {!isSectionCollapsed &&
            nodeIds.map((nodeId) => renderNodeRow(nodeId, 1))}
        </div>
      );
    },
    [collapsedSectionIds, renderNodeRow, toggleSection],
  );

  const hasAnyItems =
    snapshot.clusters.length > 0 ||
    snapshot.standaloneAgentIds.length > 0 ||
    snapshot.unclusteredNodeIds.length > 0;

  return (
    <SidebarPanel
      isCollapsed={isCollapsed}
      onToggle={onToggle}
      title={t('topics.title')}
      hideHeader
      iconCollapsed={<PanelLeftOpen size={18} />}
      iconExpanded={<PanelLeftClose size={18} />}
    >
      {isContentMounted ? (
        <div
          className="flex h-full min-h-0 flex-col overflow-hidden"
          data-testid="canvas-topics-panel"
        >
          <div className="shrink-0 px-2 pb-1.5">
            <CanvasSearchInput closeOnUnmount={false} />
          </div>
          {isSearchActive ? (
            <CanvasSearchResults />
          ) : !hasAnyItems ? (
            <div className="flex flex-1 items-center justify-center px-4">
              <EmptyState message={t('topics.empty')} />
            </div>
          ) : (
            <div
              role="tree"
              aria-label={t('topics.title')}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1"
            >
              {snapshot.clusters.map((cluster) =>
                renderSection(
                  cluster.id,
                  cluster.title || t('topics.untitled'),
                  cluster.nodeIds,
                ),
              )}
              {renderSection(
                'standalone-agents',
                t('topics.standaloneAgents'),
                snapshot.standaloneAgentIds,
              )}
              {renderSection(
                'unclustered',
                t('topics.unclustered'),
                snapshot.unclusteredNodeIds,
              )}
            </div>
          )}
        </div>
      ) : null}
    </SidebarPanel>
  );
};
