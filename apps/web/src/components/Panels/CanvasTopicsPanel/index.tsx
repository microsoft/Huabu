// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import {
  ArrowUpRight,
  FolderTree,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  computeTopicClusters,
  getTopicAgentAttentionStatus,
  TOPIC_ATTENTION_PRIORITY,
  type SpaceCardAgent,
  type TopicAttentionStatus,
  type TopicCluster,
  type TopicWorkingItem,
} from '@huabu/shared';

import { hasNodePreview } from '@/components/Nodes/previews';
import { getNodeIcon } from '@/config/nodeIcons';
import { resolvePreferredSpacePath } from '@/hooks/usePreferredSpacePath';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import {
  openPreviewNode,
  openSpaceConversation,
} from '@/store/previewWorkspace/actions';
import {
  selectActiveNodeId,
  selectActiveTab,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';
import {
  resolveNodeListLabel,
  resolveSpaceTitle,
} from '@/utils/spaceHierarchy';
import {
  buildSpacePath,
  isMobileViewport,
  parseSpaceRoute,
} from '@/utils/spaceRoute';

import { useWorkspaceActiveAgents } from './useWorkspaceActiveAgents';
import { Button } from '../../Common/Button';
import { EmptyState } from '../../Common/EmptyState';
import { toast } from '../../Common/Toast';
import { CanvasSearchInput } from '../CanvasLayerPanel/CanvasSearchInput';
import { CanvasSearchResults } from '../CanvasLayerPanel/CanvasSearchResults';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TopicAttentionDot } from '../CanvasLayerPanel/QuestionStatusDot';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { SidebarPanel } from '../SidebarPanel';
import { SIDEBAR_ROW_ACTION_CLASS } from '../sidebarRowStyles';

import type { Node } from '@xyflow/react';

const SpaceSectionIcon = getNodeIcon('spacePreview');

interface CanvasTopicsPanelProps {
  isCollapsed?: boolean;
  isContentMounted?: boolean;
  onToggle?: () => void;
}

interface RemoteActiveAgentItem {
  canvasId: string;
  spaceTitle: string | null;
  spaceUpdatedAt: number;
  agent: SpaceCardAgent;
}

function remoteStatusToAttention(
  status: SpaceCardAgent['status'],
): TopicAttentionStatus {
  if (
    status === 'approval' ||
    status === 'error' ||
    status === 'unread' ||
    status === 'running'
  ) {
    return status;
  }
  return 'idle';
}

function remoteAgentNodeData(agent: SpaceCardAgent): Record<string, unknown> {
  const base: Record<string, unknown> = {
    agentBinding: agent.agentBinding,
    agentIcon: agent.agentIcon,
    agentMode: agent.agentMode,
  };
  if (agent.status === 'approval') {
    base.status = 'running';
    base.awaitingApproval = true;
  } else if (agent.status === 'running') {
    base.status = 'running';
  } else if (agent.status === 'error') {
    base.status = 'error';
    base.viewed = false;
  } else if (agent.status === 'unread') {
    base.status = 'done';
    base.viewed = false;
  } else {
    base.status = 'idle';
    base.viewed = true;
  }
  return base;
}

function SectionHeaderIcon({
  icon,
  attentionStatus = 'idle',
}: {
  icon: React.ReactNode;
  attentionStatus?: TopicAttentionStatus;
}) {
  if (attentionStatus === 'idle') return <>{icon}</>;
  return (
    <span className="relative inline-flex">
      {icon}
      <TopicAttentionDot status={attentionStatus} />
    </span>
  );
}

function JumpToSpaceButton({
  targetCanvasId,
  currentCanvasId,
  workspaceId,
  label,
  testId,
}: {
  targetCanvasId: string;
  currentCanvasId: string | null;
  workspaceId: string | null;
  label: string;
  testId: string;
}) {
  const navigate = useNavigate();
  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      const currentView = parseSpaceRoute(window.location.pathname)?.view;
      const worldId = useWorkspaceStore.getState().worldCanvasId;
      const path =
        worldId && targetCanvasId === worldId
          ? buildSpacePath(targetCanvasId, 'canvas')
          : currentView === 'studio'
            ? buildSpacePath(targetCanvasId, 'studio')
            : resolvePreferredSpacePath(targetCanvasId);
      navigate(path, {
        state: currentCanvasId
          ? { returnToSpace: currentCanvasId, workspaceId }
          : undefined,
      });
      if (isMobileViewport()) {
        usePanelStore.getState().setLeftCollapsed(true);
      }
    },
    [currentCanvasId, navigate, targetCanvasId, workspaceId],
  );

  return (
    <Button
      variant="ghost"
      iconOnly
      size="sm"
      onClick={handleClick}
      className={clsx(SIDEBAR_ROW_ACTION_CLASS, 'max-md:opacity-100')}
      title={label}
      aria-label={label}
      data-testid={testId}
    >
      <ArrowUpRight />
    </Button>
  );
}

export const CanvasTopicsPanel: React.FC<CanvasTopicsPanelProps> = ({
  isCollapsed,
  isContentMounted = true,
  onToggle,
}) => {
  const { t } = useTranslation();
  const canvasId = useCanvasStore((s) => s.canvasId);
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const selectNodes = useCanvasStore((s) => s.selectNodes);
  const rfInstance = useCanvasStore((s) => s.rfInstance);
  const canvasWrapper = useCanvasStore((s) => s.canvasWrapper);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const spaceTitles = useWorkspaceStore((s) => s.spaceTitles);
  const activePreviewNodeId = usePreviewWorkspaceStore(selectActiveNodeId);
  const activeRemoteKey = usePreviewWorkspaceStore((state) => {
    const target = selectActiveTab(state)?.target;
    return target?.kind === 'conversation'
      ? `${target.canvasId}:${target.threadId}`
      : null;
  });
  const isSearchActive = useSearchStore((s) => s.query.length > 0);

  const [collapsedSectionIds, setCollapsedSectionIds] = useState<Set<string>>(
    () => new Set(),
  );

  // Anti-jump sort latch: when an unread/error Agent is opened in Preview,
  // `viewed` immediately flips to `true` (clearing its unread dot), while we
  // preserve its pre-view sort priority until the user switches to another tab.
  const [prevActiveNodeId, setPrevActiveNodeId] = useState<string | null>(null);
  const [latchedNode, setLatchedNode] = useState<{
    nodeId: string;
    status: TopicAttentionStatus;
  } | null>(null);

  const [latchedRemoteItem, setLatchedRemoteItem] =
    useState<RemoteActiveAgentItem | null>(null);

  const nodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const activeTargetNode = activePreviewNodeId
    ? nodeById.get(activePreviewNodeId)
    : undefined;
  const activeTargetLiveStatus: TopicAttentionStatus =
    activeTargetNode?.type === 'question'
      ? getTopicAgentAttentionStatus(activeTargetNode.data)
      : 'idle';

  if (activePreviewNodeId !== prevActiveNodeId) {
    setPrevActiveNodeId(activePreviewNodeId);
    if (!activePreviewNodeId || activeTargetLiveStatus === 'idle') {
      if (latchedNode && latchedNode.nodeId !== activePreviewNodeId) {
        setLatchedNode(null);
      } else if (!activePreviewNodeId && latchedNode) {
        setLatchedNode(null);
      }
    } else if (
      !latchedNode ||
      latchedNode.nodeId !== activePreviewNodeId ||
      TOPIC_ATTENTION_PRIORITY[activeTargetLiveStatus] >
        TOPIC_ATTENTION_PRIORITY[latchedNode.status]
    ) {
      setLatchedNode({
        nodeId: activePreviewNodeId,
        status: activeTargetLiveStatus,
      });
    }
  } else if (
    activePreviewNodeId &&
    activeTargetLiveStatus !== 'idle' &&
    (!latchedNode ||
      latchedNode.nodeId !== activePreviewNodeId ||
      TOPIC_ATTENTION_PRIORITY[activeTargetLiveStatus] >
        TOPIC_ATTENTION_PRIORITY[latchedNode.status])
  ) {
    setLatchedNode({
      nodeId: activePreviewNodeId,
      status: activeTargetLiveStatus,
    });
  }

  if (
    latchedRemoteItem &&
    activeRemoteKey !==
      `${latchedRemoteItem.canvasId}:${latchedRemoteItem.agent.threadId}`
  ) {
    setLatchedRemoteItem(null);
  }

  const sortStatusOverrides = useMemo(() => {
    if (!latchedNode || activePreviewNodeId !== latchedNode.nodeId) {
      return undefined;
    }
    return { [latchedNode.nodeId]: latchedNode.status };
  }, [activePreviewNodeId, latchedNode]);

  const snapshot = useMemo(() => {
    if (!isContentMounted) {
      return {
        clusters: [] as TopicCluster[],
        workingItems: [] as TopicWorkingItem[],
        instructionClusters: [] as TopicCluster[],
        idleStandaloneAgentIds: [] as string[],
        standaloneAgentIds: [] as string[],
        standaloneAgentsAttentionStatus: 'idle' as TopicAttentionStatus,
        unclusteredNodeIds: [] as string[],
      };
    }
    return computeTopicClusters(nodes, edges, { sortStatusOverrides });
  }, [edges, isContentMounted, nodes, sortStatusOverrides]);

  const remoteSpaces = useWorkspaceActiveAgents(
    canvasId || undefined,
    Boolean(isContentMounted && !isCollapsed && canvasId),
  );

  const { otherSpaceItems, otherSpacesAttentionStatus } = useMemo(() => {
    const items: RemoteActiveAgentItem[] = [];
    const seenKeys = new Set<string>();
    for (const space of remoteSpaces) {
      if (space.canvasId === canvasId) continue;
      for (const agent of space.agents) {
        const key = `${space.canvasId}:${agent.threadId}`;
        seenKeys.add(key);
        items.push({
          canvasId: space.canvasId,
          spaceTitle: space.title,
          spaceUpdatedAt: space.updatedAt,
          agent,
        });
      }
    }

    if (
      latchedRemoteItem &&
      latchedRemoteItem.canvasId !== canvasId &&
      activeRemoteKey ===
        `${latchedRemoteItem.canvasId}:${latchedRemoteItem.agent.threadId}` &&
      !seenKeys.has(activeRemoteKey)
    ) {
      items.push({
        ...latchedRemoteItem,
        agent: {
          ...latchedRemoteItem.agent,
          status: 'idle',
        },
      });
    }

    items.sort((a, b) => {
      const aKey = `${a.canvasId}:${a.agent.threadId}`;
      const bKey = `${b.canvasId}:${b.agent.threadId}`;
      const aLatched =
        latchedRemoteItem && aKey === activeRemoteKey
          ? remoteStatusToAttention(latchedRemoteItem.agent.status)
          : 'idle';
      const bLatched =
        latchedRemoteItem && bKey === activeRemoteKey
          ? remoteStatusToAttention(latchedRemoteItem.agent.status)
          : 'idle';
      const aPrio = Math.max(
        TOPIC_ATTENTION_PRIORITY[remoteStatusToAttention(a.agent.status)],
        TOPIC_ATTENTION_PRIORITY[aLatched],
      );
      const bPrio = Math.max(
        TOPIC_ATTENTION_PRIORITY[remoteStatusToAttention(b.agent.status)],
        TOPIC_ATTENTION_PRIORITY[bLatched],
      );
      if (bPrio !== aPrio) return bPrio - aPrio;
      const actDiff =
        (b.agent.lastActivityAt ?? 0) - (a.agent.lastActivityAt ?? 0);
      if (actDiff !== 0) return actDiff;
      return b.spaceUpdatedAt - a.spaceUpdatedAt;
    });

    let highest: TopicAttentionStatus = 'idle';
    for (const item of items) {
      const status = remoteStatusToAttention(item.agent.status);
      if (
        TOPIC_ATTENTION_PRIORITY[status] > TOPIC_ATTENTION_PRIORITY[highest]
      ) {
        highest = status;
      }
    }
    return { otherSpaceItems: items, otherSpacesAttentionStatus: highest };
  }, [activeRemoteKey, canvasId, latchedRemoteItem, remoteSpaces]);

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
      const raw = resolveNodeListLabel(
        node as { type?: string; data: Record<string, unknown> },
        spaceTitles,
        t('spacePreview.untitledSpace'),
      ).trim();
      return raw || t('topics.untitled');
    },
    [spaceTitles, t],
  );

  const activateNode = useCallback(
    (node: Node, permanent: boolean) => {
      if (node.type === 'question') {
        const preStatus = getTopicAgentAttentionStatus(node.data);
        if (preStatus !== 'idle') {
          setLatchedNode({ nodeId: node.id, status: preStatus });
        }
      }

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
      if (isMobileViewport()) {
        panel.setLeftCollapsed(true);
      }
    },
    [canvasWrapper, rfInstance, selectNodes, t],
  );

  const activateRemoteAgent = useCallback((item: RemoteActiveAgentItem) => {
    if (item.agent.status !== 'idle') {
      setLatchedRemoteItem(item);
    }
    const tabId = openSpaceConversation(
      item.canvasId,
      item.agent.nodeId,
      item.agent.threadId,
    );
    if (tabId) {
      usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
    }
    if (isMobileViewport()) {
      usePanelStore.getState().setLeftCollapsed(true);
    }
  }, []);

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

  const renderOtherSpacesSection = useCallback(() => {
    if (otherSpaceItems.length === 0) return null;
    const sectionId = 'other-spaces';
    const isSectionCollapsed = collapsedSectionIds.has(sectionId);
    return (
      <div
        key={sectionId}
        className="mb-1"
        data-testid="topic-section-other-spaces"
      >
        <TreeRowItem
          depth={0}
          role="treeitem"
          aria-expanded={!isSectionCollapsed}
          icon={
            <SectionHeaderIcon
              icon={<SpaceSectionIcon size={14} className="h-3.5! w-3.5!" />}
              attentionStatus={otherSpacesAttentionStatus}
            />
          }
          label={`${t('topics.otherSpaces')} (${otherSpaceItems.length})`}
          isCollapsible
          isCollapsed={isSectionCollapsed}
          onToggleCollapse={() => toggleSection(sectionId)}
          onClick={() => toggleSection(sectionId)}
        />
        {!isSectionCollapsed &&
          otherSpaceItems.map((item) => {
            const key = `${item.canvasId}:${item.agent.threadId}`;
            const isSelected = activeRemoteKey === key;
            const spaceLabel = resolveSpaceTitle(
              spaceTitles[item.canvasId]?.trim() || item.spaceTitle,
              t('spacePreview.untitledSpace'),
            );
            const openSpaceLabel = t('topics.openSpace', { space: spaceLabel });
            return (
              <TreeRowItem
                key={key}
                depth={1}
                role="treeitem"
                aria-selected={isSelected}
                data-testid={`topic-remote-agent-${item.canvasId}-${item.agent.nodeId}`}
                icon={
                  <LayerNodeIcon
                    node={{
                      type: 'question',
                      data: remoteAgentNodeData(item.agent),
                    }}
                  />
                }
                label={item.agent.title?.trim() || t('topics.untitled')}
                isSelected={isSelected}
                onClick={() => activateRemoteAgent(item)}
                trailing={
                  <>
                    <span
                      className="text-fg-subtle max-w-20 truncate text-[11px] select-none"
                      title={spaceLabel}
                    >
                      {spaceLabel}
                    </span>
                    <JumpToSpaceButton
                      targetCanvasId={item.canvasId}
                      currentCanvasId={canvasId}
                      workspaceId={workspaceId}
                      label={openSpaceLabel}
                      testId={`topic-open-space-${item.canvasId}-${item.agent.nodeId}`}
                    />
                  </>
                }
              />
            );
          })}
      </div>
    );
  }, [
    activateRemoteAgent,
    activeRemoteKey,
    canvasId,
    collapsedSectionIds,
    otherSpaceItems,
    otherSpacesAttentionStatus,
    spaceTitles,
    t,
    toggleSection,
    workspaceId,
  ]);

  const renderSection = useCallback(
    (
      sectionId: string,
      title: string,
      nodeIds: string[],
      attentionStatus: TopicAttentionStatus = 'idle',
    ) => {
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
            icon={
              <SectionHeaderIcon
                icon={<FolderTree size={14} className="h-3.5! w-3.5!" />}
                attentionStatus={attentionStatus}
              />
            }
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
    otherSpaceItems.length > 0 ||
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
              {renderOtherSpacesSection()}
              {snapshot.workingItems.map((item) =>
                item.kind === 'cluster' ? (
                  renderSection(
                    item.cluster.id,
                    item.cluster.title || t('topics.untitled'),
                    item.cluster.nodeIds,
                    item.cluster.attentionStatus,
                  )
                ) : (
                  <div
                    key={`promoted:${item.nodeId}`}
                    className="mb-1"
                    data-testid={`topic-promoted-agent-${item.nodeId}`}
                  >
                    {renderNodeRow(item.nodeId, 0)}
                  </div>
                ),
              )}
              {renderSection(
                'standalone-agents',
                t('topics.standaloneAgents'),
                snapshot.idleStandaloneAgentIds,
                'idle',
              )}
              {snapshot.instructionClusters.map((cluster) =>
                renderSection(
                  cluster.id,
                  cluster.title || t('topics.untitled'),
                  cluster.nodeIds,
                  cluster.attentionStatus,
                ),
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
