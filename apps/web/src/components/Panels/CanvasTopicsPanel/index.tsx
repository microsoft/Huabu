// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import {
  ArrowUpRight,
  FolderTree,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import React, { useCallback, useMemo, useRef, useState } from 'react';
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

import { getNodeIcon } from '@/config/nodeIcons';
import { resolvePreferredSpacePath } from '@/hooks/usePreferredSpacePath';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openSpaceConversation } from '@/store/previewWorkspace/actions';
import {
  selectActiveNodeId,
  selectActiveTab,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { openNodePreview } from '@/utils/activateNodeTarget';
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

import { TopicNodeRow } from './TopicNodeRow';
import { useWorkspaceActiveAgents } from './useWorkspaceActiveAgents';
import { Button } from '../../Common/Button';
import { EmptyState } from '../../Common/EmptyState';
import { toast } from '../../Common/Toast';
import { CanvasSearchInput } from '../CanvasLayerPanel/CanvasSearchInput';
import { CanvasSearchResults } from '../CanvasLayerPanel/CanvasSearchResults';
import { LayerFilterBar } from '../CanvasLayerPanel/LayerFilterBar';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { nodeMatchesLayerFilters } from '../CanvasLayerPanel/missingNodeFilter';
import { MissingNodesSummary } from '../CanvasLayerPanel/MissingNodesSummary';
import { TopicAttentionDot } from '../CanvasLayerPanel/QuestionStatusDot';
import { computeRowSelection } from '../CanvasLayerPanel/rowSelection';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useLayerFilterModel } from '../CanvasLayerPanel/useLayerFilterModel';
import {
  useTreeKeyboardNav,
  type TreeNavRow,
} from '../CanvasLayerPanel/useTreeKeyboardNav';
import { SidebarPanel } from '../SidebarPanel';
import {
  SIDEBAR_PANEL_CLASS,
  SIDEBAR_ROW_ACTION_CLASS,
  SIDEBAR_SEARCH_SLOT_CLASS,
} from '../sidebarRowStyles';

import type { DataSourceNodeLike } from '../CanvasLayerPanel/types';
import type { Node } from '@xyflow/react';

const SpaceSectionIcon = getNodeIcon('spacePreview');

/** The attribute that carries a row's id, for keyboard navigation. */
const TOPIC_ROW_ATTRIBUTE = 'data-topic-row-id';
// Row ids carry their section so a node listed in two places stays distinct.
const topicSectionRowId = (sectionId: string) => `section:${sectionId}`;
const topicSectionIdOf = (rowId: string) =>
  rowId.startsWith('section:') ? rowId.slice('section:'.length) : null;
const topicNodeRowId = (sectionId: string | null, nodeId: string) =>
  `node:${sectionId ?? ''}:${nodeId}`;
const topicRemoteRowId = (canvasId: string, threadId: string) =>
  `remote:${canvasId}:${threadId}`;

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

  // The row a Shift-click range extends from.
  const selectionAnchorRef = useRef<string | null>(null);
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

  // The chips and missing-file switch shared with Layers narrow the rows, not
  // the grouping: topics are computed over every node, then rows that do not
  // match drop out and so do the sections left empty.
  const {
    selectedKeys,
    showMissingOnly,
    toggleKey,
    setShowMissingOnly,
    availableKeys,
    missingNodeCount,
    isFilterActive,
  } = useLayerFilterModel(nodes);
  const unfilteredSnapshot = useMemo(() => {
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
    // Sketches are left out of the topics unless the filter asks for them, so
    // the grouping the filter narrows stays the default one.
    return computeTopicClusters(nodes, edges, {
      sortStatusOverrides,
      includeSketches: selectedKeys.has('sketch') || showMissingOnly,
    });
  }, [
    edges,
    isContentMounted,
    nodes,
    selectedKeys,
    showMissingOnly,
    sortStatusOverrides,
  ]);

  const snapshot = useMemo(() => {
    if (!isFilterActive) return unfilteredSnapshot;
    const keep = (nodeId: string) => {
      const node = nodeById.get(nodeId);
      return Boolean(
        node &&
        nodeMatchesLayerFilters(
          node as unknown as DataSourceNodeLike,
          selectedKeys,
          showMissingOnly,
        ),
      );
    };
    const narrow = (cluster: TopicCluster): TopicCluster => ({
      ...cluster,
      nodeIds: cluster.nodeIds.filter(keep),
    });
    const narrowed = (clusters: TopicCluster[]) =>
      clusters.map(narrow).filter((cluster) => cluster.nodeIds.length > 0);
    return {
      ...unfilteredSnapshot,
      clusters: narrowed(unfilteredSnapshot.clusters),
      instructionClusters: narrowed(unfilteredSnapshot.instructionClusters),
      workingItems: unfilteredSnapshot.workingItems.flatMap(
        (item): TopicWorkingItem[] => {
          if (item.kind === 'cluster') {
            const cluster = narrow(item.cluster);
            return cluster.nodeIds.length > 0 ? [{ ...item, cluster }] : [];
          }
          return keep(item.nodeId) ? [item] : [];
        },
      ),
      idleStandaloneAgentIds:
        unfilteredSnapshot.idleStandaloneAgentIds.filter(keep),
      standaloneAgentIds: unfilteredSnapshot.standaloneAgentIds.filter(keep),
      unclusteredNodeIds: unfilteredSnapshot.unclusteredNodeIds.filter(keep),
    };
  }, [
    isFilterActive,
    nodeById,
    selectedKeys,
    showMissingOnly,
    unfilteredSnapshot,
  ]);

  const remoteSpaces = useWorkspaceActiveAgents(
    canvasId || undefined,
    Boolean(isContentMounted && !isCollapsed && canvasId),
  );

  const { otherSpaceItems, otherSpacesAttentionStatus } = useMemo(() => {
    const items: RemoteActiveAgentItem[] = [];
    // Agents of other Spaces are not nodes here, so a node filter hides them.
    if (isFilterActive) {
      return {
        otherSpaceItems: items,
        otherSpacesAttentionStatus: 'idle' as TopicAttentionStatus,
      };
    }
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
  }, [
    activeRemoteKey,
    canvasId,
    isFilterActive,
    latchedRemoteItem,
    remoteSpaces,
  ]);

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
    (node: Node, permanent: boolean, fromPointer = true) => {
      if (node.type === 'question') {
        const preStatus = getTopicAgentAttentionStatus(node.data);
        if (preStatus !== 'idle') {
          setLatchedNode({ nodeId: node.id, status: preStatus });
        }
      }

      selectNodes([node.id], false);
      selectionAnchorRef.current = node.id;
      if (rfInstance && canvasWrapper) {
        revealNodesOnCanvas(rfInstance, canvasWrapper, [node.id]);
      }

      // A node with nothing to open is only focused; say so for an Agent
      // without a conversation, and for any other node when the canvas shows.
      // A single click previews without taking focus, so the row stays where
      // F2 and the arrow keys reach it; a double-click moves into the Preview.
      const opened = openNodePreview(node, {
        transient: !permanent,
        userInitiated: true,
        notify: false,
        preserveFocus: fromPointer && !permanent,
      });
      if (!opened && (node.type === 'question' || rfInstance)) {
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

  // The visible rows in the order they render, for keyboard navigation (the
  // same hook as the Layers tree). Row ids carry their section so a node that
  // shows in two places stays distinct; `renderSection`, `renderNodeRow` and
  // `renderOtherSpacesSection` below use the same ids.
  const keyboardModel = useMemo(() => {
    const rows: TreeNavRow[] = [];
    const activate = new Map<string, () => void>();
    const nodeOfRow = new Map<string, string>();
    if (isSearchActive || !isContentMounted) {
      return { rows, activate, nodeOfRow };
    }
    const addSection = (sectionId: string, childCount: number) => {
      const id = topicSectionRowId(sectionId);
      const collapsed = collapsedSectionIds.has(sectionId);
      rows.push({ id, parentId: null, collapsible: true, collapsed });
      activate.set(id, () => toggleSection(sectionId));
      return !collapsed && childCount > 0;
    };
    const addNodes = (sectionId: string | null, nodeIds: readonly string[]) => {
      for (const nodeId of nodeIds) {
        const node = nodeById.get(nodeId);
        if (!node) continue;
        const id = topicNodeRowId(sectionId, nodeId);
        rows.push({
          id,
          parentId: sectionId === null ? null : topicSectionRowId(sectionId),
          collapsible: false,
          collapsed: false,
        });
        activate.set(id, () => activateNode(node, false, false));
        nodeOfRow.set(id, nodeId);
      }
    };
    if (otherSpaceItems.length > 0) {
      if (addSection('other-spaces', otherSpaceItems.length)) {
        for (const item of otherSpaceItems) {
          const id = topicRemoteRowId(item.canvasId, item.agent.threadId);
          rows.push({
            id,
            parentId: topicSectionRowId('other-spaces'),
            collapsible: false,
            collapsed: false,
          });
          activate.set(id, () => activateRemoteAgent(item));
        }
      }
    }
    for (const item of snapshot.workingItems) {
      if (item.kind === 'cluster') {
        if (item.cluster.nodeIds.length === 0) continue;
        if (addSection(item.cluster.id, item.cluster.nodeIds.length)) {
          addNodes(item.cluster.id, item.cluster.nodeIds);
        }
      } else {
        addNodes(null, [item.nodeId]);
      }
    }
    const sections: [string, readonly string[]][] = [
      ['standalone-agents', snapshot.idleStandaloneAgentIds],
      ...snapshot.instructionClusters.map(
        (cluster): [string, readonly string[]] => [cluster.id, cluster.nodeIds],
      ),
      ['unclustered', snapshot.unclusteredNodeIds],
    ];
    for (const [sectionId, nodeIds] of sections) {
      if (nodeIds.length === 0) continue;
      if (addSection(sectionId, nodeIds.length)) addNodes(sectionId, nodeIds);
    }
    return { rows, activate, nodeOfRow };
  }, [
    activateNode,
    activateRemoteAgent,
    collapsedSectionIds,
    isContentMounted,
    isSearchActive,
    nodeById,
    otherSpaceItems,
    snapshot,
    toggleSection,
  ]);
  const sectionRows = keyboardModel.rows.filter((row) => row.collapsible);
  const hasAnyExpandedSection = sectionRows.some((row) => !row.collapsed);
  const toggleAllSections = useCallback(() => {
    setCollapsedSectionIds(
      hasAnyExpandedSection
        ? new Set(
            sectionRows
              .map((row) => topicSectionIdOf(row.id))
              .filter((id): id is string => id !== null),
          )
        : new Set(),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasAnyExpandedSection, keyboardModel]);
  // Selecting several rows works as in Layers (`computeRowSelection`): the
  // anchor is the row last clicked, and ranges run over the visible rows.
  const selectWithModifier = useCallback(
    (node: Node, event: React.MouseEvent) => {
      event.stopPropagation();
      const visibleIds = Array.from(new Set(keyboardModel.nodeOfRow.values()));
      const { targetIds, nextAnchor } = computeRowSelection({
        id: node.id,
        shift: event.shiftKey,
        multi: event.metaKey || event.ctrlKey,
        anchor: selectionAnchorRef.current,
        visibleIds,
        currentSelected: useCanvasStore
          .getState()
          .nodes.filter((candidate) => candidate.selected)
          .map((candidate) => candidate.id),
      });
      selectNodes(targetIds, false);
      selectionAnchorRef.current = nextAnchor;
      if (rfInstance && canvasWrapper && targetIds.length > 0) {
        revealNodesOnCanvas(rfInstance, canvasWrapper, targetIds, 400);
      }
    },
    [canvasWrapper, keyboardModel, rfInstance, selectNodes],
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const navigationState = useRef({ focusedId: null as string | null }).current;
  const activateRow = useCallback(
    (id: string) => keyboardModel.activate.get(id)?.(),
    [keyboardModel],
  );
  const setSectionCollapsed = useCallback(
    (rowId: string, collapsed: boolean) => {
      const sectionId = topicSectionIdOf(rowId);
      if (sectionId === null) return;
      setCollapsedSectionIds((prev) => {
        if (prev.has(sectionId) === collapsed) return prev;
        const next = new Set(prev);
        if (collapsed) next.add(sectionId);
        else next.delete(sectionId);
        return next;
      });
    },
    [],
  );
  const isSelectedRow = useCallback(
    (rowId: string) => {
      const nodeId = keyboardModel.nodeOfRow.get(rowId);
      return nodeId !== undefined && Boolean(nodeById.get(nodeId)?.selected);
    },
    [keyboardModel, nodeById],
  );
  const { setFocusedId, onRowKeyDown, tabIndexFor } = useTreeKeyboardNav({
    rows: keyboardModel.rows,
    containerRef: treeRef,
    rowAttribute: TOPIC_ROW_ATTRIBUTE,
    navigationState,
    isPreferred: isSelectedRow,
    onActivate: activateRow,
    onSetCollapsed: setSectionCollapsed,
  });
  /** The props a section header or remote row needs for keyboard navigation. */
  const rowNav = useCallback(
    (rowId: string) => ({
      [TOPIC_ROW_ATTRIBUTE]: rowId,
      tabIndex: tabIndexFor(rowId),
      onFocus: () => setFocusedId(rowId),
      onKeyDown: (event: React.KeyboardEvent) => onRowKeyDown(rowId, event),
    }),
    [onRowKeyDown, setFocusedId, tabIndexFor],
  );

  const renderNodeRow = useCallback(
    (nodeId: string, depth: number, sectionId: string | null) => {
      const node = nodeById.get(nodeId);
      if (!node) return null;
      // As in Layers, the selection alone decides, so what is highlighted is
      // what Move and Delete act on.
      const isSelected = Boolean(node.selected);
      return (
        <TopicNodeRow
          key={node.id}
          node={node}
          depth={depth}
          label={getNodeLabel(node)}
          isSelected={isSelected}
          onActivate={activateNode}
          onModifierSelect={selectWithModifier}
          rowId={topicNodeRowId(sectionId, nodeId)}
          tabIndex={tabIndexFor(topicNodeRowId(sectionId, nodeId))}
          onRowFocus={setFocusedId}
          onRowKeyDown={onRowKeyDown}
        />
      );
    },
    [
      activateNode,
      getNodeLabel,
      nodeById,
      onRowKeyDown,
      selectWithModifier,
      setFocusedId,
      tabIndexFor,
    ],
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
              icon={<SpaceSectionIcon size={14} />}
              attentionStatus={otherSpacesAttentionStatus}
            />
          }
          label={`${t('topics.otherSpaces')} (${otherSpaceItems.length})`}
          isCollapsible
          isCollapsed={isSectionCollapsed}
          onToggleCollapse={() => toggleSection(sectionId)}
          onClick={() => toggleSection(sectionId)}
          {...rowNav(topicSectionRowId(sectionId))}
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
                {...rowNav(
                  topicRemoteRowId(item.canvasId, item.agent.threadId),
                )}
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
    rowNav,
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
                icon={<FolderTree size={14} />}
                attentionStatus={attentionStatus}
              />
            }
            label={`${title} (${nodeIds.length})`}
            isCollapsible
            isCollapsed={isSectionCollapsed}
            onToggleCollapse={() => toggleSection(sectionId)}
            onClick={() => toggleSection(sectionId)}
            {...rowNav(topicSectionRowId(sectionId))}
          />
          {!isSectionCollapsed &&
            nodeIds.map((nodeId) => renderNodeRow(nodeId, 1, sectionId))}
        </div>
      );
    },
    [collapsedSectionIds, renderNodeRow, rowNav, toggleSection],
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
      className={SIDEBAR_PANEL_CLASS}
      hideHeader
      iconCollapsed={<PanelLeftOpen size={16} />}
      iconExpanded={<PanelLeftClose size={16} />}
    >
      {isContentMounted ? (
        <div
          className="flex h-full min-h-0 flex-col overflow-hidden"
          data-testid="canvas-topics-panel"
        >
          <div className={SIDEBAR_SEARCH_SLOT_CLASS}>
            <CanvasSearchInput closeOnUnmount={false} />
          </div>
          <LayerFilterBar
            availableKeys={availableKeys}
            selectedKeys={selectedKeys}
            onToggleKey={toggleKey}
            hasAnyFrame={sectionRows.length > 0}
            hasAnyExpandedFrame={hasAnyExpandedSection}
            onToggleAllFrames={toggleAllSections}
            isSearchActive={isSearchActive}
            collapseAllTitles={{
              collapse: t('topics.collapseAll'),
              expand: t('topics.expandAll'),
            }}
          />
          {missingNodeCount > 0 && (
            <MissingNodesSummary
              count={missingNodeCount}
              isActive={showMissingOnly}
              isDisabled={isSearchActive}
              onToggle={() => setShowMissingOnly(!showMissingOnly)}
              onClear={() => setShowMissingOnly(false)}
            />
          )}
          {isSearchActive ? (
            <CanvasSearchResults />
          ) : !hasAnyItems ? (
            <div className="flex flex-1 items-center justify-center px-4">
              <EmptyState
                message={
                  showMissingOnly
                    ? t('topics.noMissingMatches')
                    : isFilterActive
                      ? t('topics.noMatches')
                      : t('topics.empty')
                }
              />
            </div>
          ) : (
            <div
              ref={treeRef}
              role="tree"
              aria-multiselectable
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
                    {renderNodeRow(item.nodeId, 0, null)}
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
