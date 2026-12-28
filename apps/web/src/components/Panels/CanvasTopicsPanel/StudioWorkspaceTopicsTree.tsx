// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { ArrowUpRight, Eye, EyeOff, FolderTree, Pencil } from 'lucide-react';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  computeTopicClusters,
  getAgentSourceAttachmentRelations,
  getNodeLastActivityAt,
  getTopicAgentAttentionStatus,
  TOPIC_ATTENTION_PRIORITY,
  type SpaceCardAgent,
  type TopicAttentionStatus,
  type TopicCluster,
  type TopicClusteringResult,
  type TopicNavigationRelation,
  type TopicWorkingItem,
} from '@huabu/shared';
import { readAgentSources } from '@huabu/shared/canvas-engine';

import { hasNodePreview } from '@/components/Nodes/previewableNodeTypes';
import { renameSpaceTitle } from '@/components/Nodes/spacePreview/spaceRename';
import {
  getSpacePreviewTargetId,
  openSpaceShortcutTarget,
} from '@/components/Nodes/spacePreview/spaceShortcutActions';
import { getNodeIcon } from '@/config/nodeIcons';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import { useHiddenSpacesStore } from '@/store/hiddenSpacesStore';
import { useIdentityStore } from '@/store/identityStore';
import { usePanelStore } from '@/store/panelStore';
import {
  openPreviewNode,
  openSpaceConversation,
} from '@/store/previewWorkspace/actions';
import {
  selectActiveTab,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import {
  canWriteSpaceAccess,
  deleteSpaceNodes,
  ensureSpaceLoaded,
  retainSpaceDocument,
  tryRenameSpaceNode,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { writeChatNodesDragData } from '@/utils/io/chatNodeDrop';
import { resolveNodeListLabel } from '@/utils/spaceHierarchy';
import {
  buildSpacePath,
  isMobileViewport,
  parseSpaceRoute,
} from '@/utils/spaceRoute';

import {
  StudioActiveAgentsPanel,
  type StudioActiveAgent,
} from './StudioActiveAgentsPanel';
import {
  buildStudioTopicRows,
  projectStudioTopicAttachments,
  type StudioTopicAttachments,
  type StudioTopicRow,
} from './studioTopicRows';
import { useStudioTopicGeometry } from './useStudioTopicGeometry';
import { useWorkspaceActiveAgents } from './useWorkspaceActiveAgents';
import { Button } from '../../Common/Button';
import { DropdownMenuItem } from '../../Common/DropdownMenu';
import { EmptyState } from '../../Common/EmptyState';
import { MENU_SEPARATOR_CLASS } from '../../Common/menuStyles';
import { toast } from '../../Common/Toast';
import { CanvasSearchInput } from '../CanvasLayerPanel/CanvasSearchInput';
import { CanvasSearchResults } from '../CanvasLayerPanel/CanvasSearchResults';
import { LayerFilterBar } from '../CanvasLayerPanel/LayerFilterBar';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { nodeMatchesLayerFilters } from '../CanvasLayerPanel/missingNodeFilter';
import { MissingNodesSummary } from '../CanvasLayerPanel/MissingNodesSummary';
import { TopicAttentionDot } from '../CanvasLayerPanel/QuestionStatusDot';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useLayerFilterModel } from '../CanvasLayerPanel/useLayerFilterModel';
import {
  BatchNodeActionMenuItems,
  NodeActionMenuItems,
  TopicClusterActionMenuItems,
} from '../NodeActionMenuItems';
import {
  filterDeletableSidebarNodeIds,
  resolveOrderedSidebarBatchIds,
  resolveSidebarMultiSelection,
  useSidebarSelectionStore,
  useStudioSidebarEscapeClear,
} from '../sidebarMultiSelection';
import { SIDEBAR_ROW_ACTION_CLASS } from '../sidebarRowStyles';

import type { DataSourceNodeLike } from '../CanvasLayerPanel/types';
import type { Edge, Node } from '@xyflow/react';

const SpaceSectionIcon = getNodeIcon('spacePreview');
const EMPTY_NODES: Node[] = [];
const EMPTY_EDGES: Edge[] = [];

const SPACE_ROW_RENAME_ERROR_KEY = {
  conflict: 'layers.spaceRenameConflict',
  changed: 'layers.spaceRenameChanged',
  failed: 'layers.spaceRenameFailed',
} as const;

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
  if (attentionStatus === 'idle') {
    return <>{icon}</>;
  }
  return (
    <span className="relative inline-flex">
      {icon}
      <TopicAttentionDot status={attentionStatus} />
    </span>
  );
}

interface StudioSpaceSnapshot {
  attachmentsByAgent: ReadonlyMap<string, readonly string[]>;
  clusters: TopicCluster[];
  workingItems: TopicWorkingItem[];
  instructionClusters: TopicCluster[];
  idleStandaloneAgentIds: string[];
  standaloneAgentIds: string[];
  standaloneAgentsAttentionStatus: TopicAttentionStatus;
  unclusteredNodeIds: string[];
}

interface StudioSpaceEntry {
  canvasId: string;
  title: string;
  isHidden: boolean;
  isLoaded: boolean;
  isLoading: boolean;
  loadError: string | null;
  canWrite: boolean;
  nodes: Node[];
  edges: Edge[];
  nodeById: Map<string, Node>;
  snapshot: StudioSpaceSnapshot | null;
  attachments: StudioTopicAttachments;
  remoteAgents: SpaceCardAgent[];
  allRemoteAgents: SpaceCardAgent[];
  attentionStatus: TopicAttentionStatus;
  lastActivityAt: number;
}

interface StudioLatchedAgent {
  canvasId: string;
  nodeId: string;
  status: TopicAttentionStatus;
  sortActivityAt: number;
}

interface StudioTopicMruState {
  seq: number;
  prevActiveAgentKey: string | null;
  prevLiveStatusesByCanvas: Record<
    string,
    Record<string, TopicAttentionStatus>
  >;
  viewedAtByCanvas: Record<string, Record<string, number>>;
  latchedAgent: StudioLatchedAgent | null;
}

function createInitialStudioTopicMruState(): StudioTopicMruState {
  return {
    seq: 0,
    prevActiveAgentKey: null,
    prevLiveStatusesByCanvas: {},
    viewedAtByCanvas: {},
    latchedAgent: null,
  };
}

function getEntryAgentNodes(entry: StudioSpaceEntry): Node[] {
  return entry.isLoaded
    ? entry.nodes.filter((node) => node.type === 'question')
    : entry.allRemoteAgents.map((agent) => ({
        id: agent.nodeId,
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          ...remoteAgentNodeData(agent),
          label: agent.title,
          threadId: agent.threadId,
          lastActivityAt: agent.lastActivityAt,
        },
      }));
}

function getActiveNodeId(
  target: {
    kind: string;
    canvasId?: string;
    nodeId?: string;
    threadId?: string;
  } | null,
  nodes: Node[],
): string | null {
  if (!target || target.kind === 'file') return null;
  if (target.kind === 'node' || target.kind === 'conversation') {
    return target.nodeId ?? null;
  }
  if (target.kind === 'chat') {
    return (
      nodes.find(
        (node) =>
          node.type === 'question' && node.data.threadId === target.threadId,
      )?.id ?? null
    );
  }
  return null;
}

function equalStatusMaps(
  a: Record<string, TopicAttentionStatus> | undefined,
  b: Record<string, TopicAttentionStatus>,
): boolean {
  if (!a) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

function reconcileStudioTopicMruState(
  prev: StudioTopicMruState,
  entries: StudioSpaceEntry[],
  activeTabTarget: {
    kind: string;
    canvasId?: string;
    nodeId?: string;
    threadId?: string;
  } | null,
): StudioTopicMruState {
  let nextSeq = prev.seq;
  let changed = false;
  let nextViewedAtByCanvas = prev.viewedAtByCanvas;
  let nextPrevLiveStatusesByCanvas = prev.prevLiveStatusesByCanvas;
  let maxObservedActivity = 0;
  const liveStatusesByCanvas: Record<
    string,
    Record<string, TopicAttentionStatus>
  > = {};

  const bumpSeq = (latestActivityAt: number): number => {
    nextSeq = Math.max(Date.now(), latestActivityAt + 1, nextSeq + 1);
    changed = true;
    return nextSeq;
  };
  const setViewedAt = (canvasId: string, nodeId: string) => {
    const viewedAt = bumpSeq(maxObservedActivity);
    if (nextViewedAtByCanvas === prev.viewedAtByCanvas) {
      nextViewedAtByCanvas = { ...prev.viewedAtByCanvas };
    }
    nextViewedAtByCanvas[canvasId] = {
      ...nextViewedAtByCanvas[canvasId],
      [nodeId]: viewedAt,
    };
  };

  for (const entry of entries) {
    const statuses: Record<string, TopicAttentionStatus> = {};
    for (const node of getEntryAgentNodes(entry)) {
      maxObservedActivity = Math.max(
        maxObservedActivity,
        getNodeLastActivityAt(node.data),
      );
      if (node.type === 'question') {
        statuses[node.id] = getTopicAgentAttentionStatus(node.data);
      }
    }
    liveStatusesByCanvas[entry.canvasId] = statuses;
    const previousStatuses = prev.prevLiveStatusesByCanvas[entry.canvasId];
    if (equalStatusMaps(previousStatuses, statuses)) continue;

    if (previousStatuses) {
      for (const [nodeId, status] of Object.entries(statuses)) {
        if (
          previousStatuses[nodeId] !== undefined &&
          previousStatuses[nodeId] !== 'idle' &&
          status === 'idle'
        ) {
          setViewedAt(entry.canvasId, nodeId);
        }
      }
    }
    if (nextPrevLiveStatusesByCanvas === prev.prevLiveStatusesByCanvas) {
      nextPrevLiveStatusesByCanvas = {
        ...prev.prevLiveStatusesByCanvas,
      };
    }
    nextPrevLiveStatusesByCanvas[entry.canvasId] = statuses;
    changed = true;
  }

  const activeEntry = activeTabTarget?.canvasId
    ? entries.find((entry) => entry.canvasId === activeTabTarget.canvasId)
    : undefined;
  const activeCanvasId = activeEntry?.canvasId;
  const activeNodes = activeEntry ? getEntryAgentNodes(activeEntry) : [];
  const activeNodeId = activeEntry
    ? getActiveNodeId(activeTabTarget, activeNodes)
    : null;
  const activeNode = activeNodeId
    ? activeNodes.find((node) => node.id === activeNodeId)
    : undefined;
  const activeStatus =
    activeNode?.type === 'question' && activeCanvasId
      ? liveStatusesByCanvas[activeCanvasId]?.[activeNode.id]
      : undefined;
  const activeAgentKey =
    activeCanvasId && activeNode ? `${activeCanvasId}:${activeNode.id}` : null;
  let latchedAgent = prev.latchedAgent;
  if (
    latchedAgent &&
    (latchedAgent.canvasId !== activeEntry?.canvasId ||
      latchedAgent.nodeId !== activeNodeId)
  ) {
    const releasedStatus =
      liveStatusesByCanvas[latchedAgent.canvasId]?.[latchedAgent.nodeId] ??
      nextPrevLiveStatusesByCanvas[latchedAgent.canvasId]?.[
        latchedAgent.nodeId
      ];
    if (releasedStatus === 'idle') {
      setViewedAt(latchedAgent.canvasId, latchedAgent.nodeId);
    }
    latchedAgent = null;
    changed = true;
  }

  if (activeAgentKey !== prev.prevActiveAgentKey) {
    changed = true;
    if (activeCanvasId && activeNode && activeStatus === 'idle') {
      setViewedAt(activeCanvasId, activeNode.id);
    }
  }

  if (activeEntry && activeNode && activeNodeId && activeStatus) {
    if (activeStatus !== 'idle') {
      if (
        !latchedAgent ||
        latchedAgent.canvasId !== activeEntry.canvasId ||
        latchedAgent.nodeId !== activeNodeId
      ) {
        const priorViewed =
          nextViewedAtByCanvas[activeEntry.canvasId]?.[activeNodeId] ?? 0;
        latchedAgent = {
          canvasId: activeEntry.canvasId,
          nodeId: activeNodeId,
          status: activeStatus,
          sortActivityAt: Math.max(
            getNodeLastActivityAt(activeNode.data),
            priorViewed,
          ),
        };
        changed = true;
      } else if (
        TOPIC_ATTENTION_PRIORITY[activeStatus] >
        TOPIC_ATTENTION_PRIORITY[latchedAgent.status]
      ) {
        latchedAgent = { ...latchedAgent, status: activeStatus };
        changed = true;
      }
    }
  }

  if (!changed) return prev;
  return {
    seq: nextSeq,
    prevActiveAgentKey: activeAgentKey,
    prevLiveStatusesByCanvas: nextPrevLiveStatusesByCanvas,
    viewedAtByCanvas: nextViewedAtByCanvas,
    latchedAgent,
  };
}

function maxAttention(
  a: TopicAttentionStatus,
  b: TopicAttentionStatus,
): TopicAttentionStatus {
  return TOPIC_ATTENTION_PRIORITY[b] > TOPIC_ATTENTION_PRIORITY[a] ? b : a;
}

export function StudioWorkspaceTopicsTree({
  isCollapsed,
  isContentMounted = true,
}: {
  isCollapsed?: boolean;
  isContentMounted?: boolean;
}): React.JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const routeCanvasId = parseSpaceRoute(location.pathname)?.canvasId ?? '';

  const canvasId = useCanvasStore((s) => s.canvasId);
  const canvasTitle = useCanvasStore((s) => s.canvasTitle);
  const primaryNodes = useCanvasStore((s) => s.nodes);
  const primaryEdges = useCanvasStore((s) => s.edges);
  const primaryCanWrite = useCanvasStore(selectCanWriteCanvas);
  const primaryTryRename = useCanvasStore((s) => s.tryRename);

  const pooledDocuments = useSpaceDocumentStore((s) => s.documents);

  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const isWorkspaceReady = useWorkspaceStore((s) => s.isReady);
  const isWorkspaceSyncing = useWorkspaceStore((s) => s.isSyncing);
  const spaceTitles = useWorkspaceStore((s) => s.spaceTitles);
  const spaceSummaries = useWorkspaceStore((s) => s.spaceSummaries);
  const spaceTitlesStatus = useWorkspaceStore((s) => s.spaceTitlesStatus);
  const isBubble = useIdentityStore((s) => s.identity?.provider === 'bubble');

  const hiddenCanvasIds = useHiddenSpacesStore((s) => s.hiddenCanvasIds);
  const showHiddenSpaces = useHiddenSpacesStore((s) => s.showHiddenSpaces);
  const hideSpace = useHiddenSpacesStore((s) => s.hideSpace);
  const unhideSpace = useHiddenSpacesStore((s) => s.unhideSpace);
  const setShowHiddenSpaces = useHiddenSpacesStore(
    (s) => s.setShowHiddenSpaces,
  );

  const previewTabs = usePreviewWorkspaceStore((s) => s.workspace.tabs);
  const activeTabTarget = usePreviewWorkspaceStore(
    (s) => selectActiveTab(s)?.target ?? null,
  );
  const isSearchActive = useSearchStore((s) => s.query.length > 0);

  const studioSelectedCanvasId = useSidebarSelectionStore((s) => s.canvasId);
  const studioSelectedIds = useSidebarSelectionStore((s) => s.selectedIds);
  useStudioSidebarEscapeClear(studioSelectedIds !== null);

  const topicsTreeRef = useRef<HTMLDivElement>(null);
  const [collapseOverrides, setCollapseOverrides] = useState<
    Record<string, boolean>
  >(() => ({}));
  const [topicMruState, setTopicMruState] = useState(
    createInitialStudioTopicMruState,
  );
  const [activeMenuSpace, setActiveMenuSpace] = useState<{
    workspaceId: string;
    canvasId: string;
  } | null>(null);

  useEffect(() => {
    if (
      !activeMenuSpace ||
      activeMenuSpace.workspaceId !== workspaceId ||
      activeMenuSpace.canvasId === canvasId
    ) {
      return;
    }
    const sourceId = activeMenuSpace.canvasId;
    const release = retainSpaceDocument(sourceId);
    let current = true;
    void ensureSpaceLoaded(sourceId).then(() => {
      if (
        current &&
        useSpaceDocumentStore.getState().documents[sourceId]?.loadError
      ) {
        toast(t('topics.loadSpaceFailed'), { tone: 'danger' });
      }
    });
    return () => {
      current = false;
      release();
    };
  }, [activeMenuSpace, canvasId, t, workspaceId]);

  useEffect(() => {
    if (
      !isContentMounted ||
      isCollapsed ||
      !isWorkspaceReady ||
      isWorkspaceSyncing
    ) {
      return;
    }
    if (spaceTitlesStatus === 'idle') {
      void useWorkspaceStore.getState().refreshSpaceTitles();
    }
  }, [
    isCollapsed,
    isContentMounted,
    isWorkspaceReady,
    isWorkspaceSyncing,
    spaceTitlesStatus,
  ]);

  const remoteSpaces = useWorkspaceActiveAgents(
    undefined,
    Boolean(isContentMounted && !isCollapsed),
  );

  const openTabCanvasIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of Object.values(previewTabs)) {
      if (tab.target.kind !== 'file' && tab.target.canvasId) {
        ids.add(tab.target.canvasId);
      }
    }
    return ids;
  }, [previewTabs]);

  const activeTabCanvasId =
    activeTabTarget && activeTabTarget.kind !== 'file'
      ? activeTabTarget.canvasId
      : null;

  const allLoadedNodes = useMemo(() => {
    const combined: Node[] = [];
    if (canvasId) {
      combined.push(...primaryNodes);
    }
    for (const [id, doc] of Object.entries(pooledDocuments)) {
      if (
        id &&
        id !== canvasId &&
        !doc.isLoading &&
        !doc.notFound &&
        !doc.loadError
      ) {
        combined.push(...doc.nodes);
      }
    }
    return combined;
  }, [canvasId, pooledDocuments, primaryNodes]);

  const hasRemoteAgents = remoteSpaces.some((space) => space.agents.length > 0);
  const filterNodes = useMemo(
    () =>
      hasRemoteAgents
        ? [...allLoadedNodes, { type: 'question', data: {} }]
        : allLoadedNodes,
    [allLoadedNodes, hasRemoteAgents],
  );
  const {
    selectedKeys,
    showMissingOnly,
    toggleKey,
    setShowMissingOnly,
    availableKeys,
    missingNodeCount,
    isFilterActive,
  } = useLayerFilterModel(filterNodes);
  const agentsOnly =
    selectedKeys.size === 1 &&
    selectedKeys.has('question') &&
    !showMissingOnly &&
    !isSearchActive;
  const agentSectionPrefix = agentsOnly ? 'agents-only:agent:' : 'agent:';

  const [geometrySpaceIds, setGeometrySpaceIds] = useState(
    () => new Set<string>(),
  );
  const geometrySources = useMemo(() => {
    const sources = new Map<string, Node[]>();
    if (canvasId && geometrySpaceIds.has(canvasId))
      sources.set(canvasId, primaryNodes);
    for (const [id, doc] of Object.entries(pooledDocuments)) {
      if (
        geometrySpaceIds.has(id) &&
        id !== canvasId &&
        !doc.isLoading &&
        !doc.notFound &&
        !doc.loadError
      ) {
        sources.set(id, doc.nodes);
      }
    }
    return sources;
  }, [canvasId, geometrySpaceIds, pooledDocuments, primaryNodes]);
  const geometryBySpace = useStudioTopicGeometry(
    geometrySources,
    Boolean(isContentMounted && !isCollapsed && !isSearchActive),
    selectedKeys.has('sketch') || showMissingOnly,
  );
  const [snapshotCache] = useState(
    () =>
      new Map<
        string,
        {
          nodeKey: string;
          edges: Edge[];
          affinities?: readonly TopicNavigationRelation[];
          optionsKey: string;
          result: TopicClusteringResult;
        }
      >(),
  );
  const [nodeKeys] = useState(() => new WeakMap<Node[], string>());
  useEffect(() => {
    for (const id of snapshotCache.keys()) {
      if (id !== canvasId && !pooledDocuments[id]) snapshotCache.delete(id);
    }
  }, [canvasId, pooledDocuments, snapshotCache]);

  const { visibleSpaces, hiddenSpacesCount, nonHiddenSpaceIds } =
    useMemo(() => {
      const hiddenSet = new Set(hiddenCanvasIds);
      const remoteById = new Map(remoteSpaces.map((s) => [s.canvasId, s]));
      const candidateIds = new Set<string>();

      for (const [id, title] of Object.entries(spaceTitles)) {
        if (id && title !== null) candidateIds.add(id);
      }
      for (const remote of remoteSpaces) {
        if (remote.canvasId) candidateIds.add(remote.canvasId);
      }
      for (const [id, doc] of Object.entries(pooledDocuments)) {
        if (id && !doc.notFound) candidateIds.add(id);
      }
      for (const id of openTabCanvasIds) {
        if (id) candidateIds.add(id);
      }
      if (canvasId) {
        candidateIds.add(canvasId);
      }

      let hiddenCount = 0;
      const nonHiddenIds: string[] = [];
      const entries: StudioSpaceEntry[] = [];

      for (const spaceId of candidateIds) {
        const isHidden = hiddenSet.has(spaceId);
        if (isHidden) {
          hiddenCount += 1;
          if (!showHiddenSpaces) continue;
        } else {
          nonHiddenIds.push(spaceId);
        }

        const isPrimary = Boolean(canvasId && spaceId === canvasId);
        const pooledDoc = !isPrimary ? pooledDocuments[spaceId] : undefined;
        const loadError = !isPrimary ? (pooledDoc?.loadError ?? null) : null;
        const isLoaded =
          isPrimary ||
          Boolean(
            pooledDoc &&
            !pooledDoc.isLoading &&
            !pooledDoc.notFound &&
            !pooledDoc.loadError,
          );
        const isLoading = Boolean(!isPrimary && pooledDoc?.isLoading);
        const rawNodes = isPrimary
          ? primaryNodes
          : isLoaded && pooledDoc
            ? pooledDoc.nodes
            : EMPTY_NODES;
        const edges = isPrimary
          ? primaryEdges
          : isLoaded && pooledDoc
            ? pooledDoc.edges
            : EMPTY_EDGES;
        const canWrite = isPrimary
          ? primaryCanWrite
          : pooledDoc
            ? canWriteSpaceAccess(spaceId, pooledDoc.access)
            : true;

        const remoteEntry = remoteById.get(spaceId);
        const remoteAgents = (remoteEntry?.agents ?? []).filter(
          (a) => a.status !== 'unknown',
        );
        const visibleRemoteAgents =
          isFilterActive &&
          (showMissingOnly ||
            (selectedKeys.size > 0 && !selectedKeys.has('question')))
            ? []
            : remoteAgents;
        const remoteAgentByNodeId = new Map(
          remoteAgents.map((agent) => [agent.nodeId, agent]),
        );

        const nodes =
          !isPrimary && isLoaded && remoteAgentByNodeId.size > 0
            ? rawNodes.map((node) => {
                if (node.type !== 'question') return node;
                const live = remoteAgentByNodeId.get(node.id);
                if (!live) return node;
                const liveAttention = remoteStatusToAttention(live.status);
                const localAttention = getTopicAgentAttentionStatus(node.data);
                const shouldUpgradeAttention =
                  TOPIC_ATTENTION_PRIORITY[liveAttention] >
                  TOPIC_ATTENTION_PRIORITY[localAttention];
                const localActivity = getNodeLastActivityAt(node.data);
                const nextActivity = Math.max(
                  localActivity,
                  live.lastActivityAt ?? 0,
                );
                if (!shouldUpgradeAttention && nextActivity === localActivity) {
                  return node;
                }
                const liveData = shouldUpgradeAttention
                  ? remoteAgentNodeData(live)
                  : null;
                return {
                  ...node,
                  data: {
                    ...node.data,
                    ...(liveData
                      ? {
                          status: liveData.status,
                          awaitingApproval: liveData.awaitingApproval,
                          viewed: liveData.viewed,
                        }
                      : {}),
                    ...(nextActivity > localActivity
                      ? { lastActivityAt: nextActivity }
                      : {}),
                  },
                };
              })
            : rawNodes;

        const nodeById = new Map(nodes.map((node) => [node.id, node]));
        const activeNodeId = getActiveNodeId(activeTabTarget, nodes);
        const activeLatch =
          topicMruState.latchedAgent?.canvasId === spaceId &&
          topicMruState.latchedAgent.nodeId === activeNodeId
            ? topicMruState.latchedAgent
            : null;
        const viewedMap = topicMruState.viewedAtByCanvas[spaceId];
        const sortActivityOverrides: Record<string, number> = {};
        for (const [nodeId, viewedAt] of Object.entries(viewedMap ?? {})) {
          const node = nodeById.get(nodeId);
          if (node) {
            sortActivityOverrides[nodeId] = Math.max(
              getNodeLastActivityAt(node.data),
              viewedAt,
            );
          }
        }
        if (activeLatch) {
          sortActivityOverrides[activeLatch.nodeId] =
            activeLatch.sortActivityAt;
        }
        const sortStatusOverrides = activeLatch
          ? { [activeLatch.nodeId]: activeLatch.status }
          : undefined;
        const affinities = geometryBySpace.get(spaceId)?.affinities;
        const optionsKey = JSON.stringify([
          selectedKeys.has('sketch') || showMissingOnly,
          sortStatusOverrides,
          sortActivityOverrides,
          remoteAgents.map((agent) => [
            agent.nodeId,
            agent.status,
            agent.lastActivityAt,
          ]),
        ]);
        const cached = snapshotCache.get(spaceId);
        let nodeKey = nodeKeys.get(rawNodes);
        if (nodeKey === undefined) {
          nodeKey = JSON.stringify(
            rawNodes.map((node) => [
              node.id,
              node.type,
              node.parentId,
              node.data.label,
              node.data.labelSource,
              node.data.noteNodeId,
              node.type === 'question' ? node.data.threadId : null,
              node.type !== 'question' && node.type !== 'frame'
                ? Array.from(
                    new Set(
                      readAgentSources(node.data).map(
                        (source) => source.threadId,
                      ),
                    ),
                  ).sort()
                : null,
              node.type === 'question'
                ? getTopicAgentAttentionStatus(node.data)
                : null,
              getNodeLastActivityAt(node.data),
            ]),
          );
          nodeKeys.set(rawNodes, nodeKey);
        }
        const unfilteredSnapshot = !isLoaded
          ? null
          : cached?.nodeKey === nodeKey &&
              cached.edges === edges &&
              cached.affinities === affinities &&
              cached.optionsKey === optionsKey
            ? cached.result
            : computeTopicClusters(nodes, edges, {
                virtualRelations: [
                  ...(affinities ?? []),
                  ...getAgentSourceAttachmentRelations(nodes),
                ],
                sortStatusOverrides,
                sortActivityOverrides:
                  Object.keys(sortActivityOverrides).length > 0
                    ? sortActivityOverrides
                    : undefined,
                includeSketches: selectedKeys.has('sketch') || showMissingOnly,
                includeSketchAttachments: true,
              });
        if (unfilteredSnapshot && cached?.result !== unfilteredSnapshot) {
          snapshotCache.set(spaceId, {
            nodeKey,
            edges,
            affinities,
            optionsKey,
            result: unfilteredSnapshot,
          });
        }
        const snapshot = (() => {
          if (!unfilteredSnapshot || !isFilterActive) {
            return unfilteredSnapshot;
          }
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
            clusters
              .map(narrow)
              .filter((cluster) => cluster.nodeIds.length > 0);
          return {
            ...unfilteredSnapshot,
            clusters: narrowed(unfilteredSnapshot.clusters),
            instructionClusters: narrowed(
              unfilteredSnapshot.instructionClusters,
            ),
            workingItems: unfilteredSnapshot.workingItems.flatMap(
              (item): TopicWorkingItem[] => {
                if (item.kind === 'cluster') {
                  const cluster = narrow(item.cluster);
                  return cluster.nodeIds.length > 0
                    ? [{ ...item, cluster }]
                    : [];
                }
                return keep(item.nodeId) ? [item] : [];
              },
            ),
            idleStandaloneAgentIds:
              unfilteredSnapshot.idleStandaloneAgentIds.filter(keep),
            standaloneAgentIds:
              unfilteredSnapshot.standaloneAgentIds.filter(keep),
            unclusteredNodeIds:
              unfilteredSnapshot.unclusteredNodeIds.filter(keep),
          };
        })();

        let attentionStatus: TopicAttentionStatus = 'idle';
        let lastActivityAt = Math.max(
          spaceSummaries[spaceId]?.updatedAt ?? 0,
          remoteEntry?.updatedAt ?? 0,
        );

        if (snapshot) {
          for (const item of snapshot.workingItems) {
            if (item.kind === 'cluster') {
              attentionStatus = maxAttention(
                attentionStatus,
                item.cluster.attentionStatus,
              );
            } else {
              const agentNode = nodeById.get(item.nodeId);
              if (agentNode?.type === 'question') {
                attentionStatus = maxAttention(
                  attentionStatus,
                  getTopicAgentAttentionStatus(agentNode.data),
                );
              }
            }
          }
          attentionStatus = maxAttention(
            attentionStatus,
            snapshot.standaloneAgentsAttentionStatus,
          );
          for (const cluster of snapshot.instructionClusters) {
            attentionStatus = maxAttention(
              attentionStatus,
              cluster.attentionStatus,
            );
          }
          for (const node of nodes) {
            const act = getNodeLastActivityAt(node.data);
            if (act > lastActivityAt) lastActivityAt = act;
          }
        }
        for (const agent of remoteAgents) {
          attentionStatus = maxAttention(
            attentionStatus,
            remoteStatusToAttention(agent.status),
          );
          const act = agent.lastActivityAt ?? 0;
          if (act > lastActivityAt) lastActivityAt = act;
        }

        const title =
          spaceTitles[spaceId]?.trim() ||
          pooledDoc?.title?.trim() ||
          remoteEntry?.title?.trim() ||
          (isPrimary ? canvasTitle?.trim() : '') ||
          t('canvasList.untitled');

        entries.push({
          canvasId: spaceId,
          title,
          isHidden,
          isLoaded,
          isLoading,
          loadError,
          canWrite,
          nodes,
          edges,
          nodeById,
          snapshot,
          attachments: projectStudioTopicAttachments(
            new Set(
              agentsOnly
                ? nodeById.keys()
                : snapshot
                  ? [
                      ...snapshot.clusters.flatMap(
                        (cluster) => cluster.nodeIds,
                      ),
                      ...snapshot.standaloneAgentIds,
                      ...snapshot.unclusteredNodeIds,
                    ]
                  : [],
            ),
            nodeById,
            snapshot?.attachmentsByAgent ?? new Map(),
            geometryBySpace.get(spaceId),
          ),
          remoteAgents: visibleRemoteAgents,
          allRemoteAgents: remoteAgents,
          attentionStatus,
          lastActivityAt,
        });
      }

      entries.sort((a, b) => {
        if (routeCanvasId) {
          const routeDiff =
            Number(b.canvasId === routeCanvasId) -
            Number(a.canvasId === routeCanvasId);
          if (routeDiff !== 0) return routeDiff;
        }
        if (a.isHidden !== b.isHidden) {
          return a.isHidden ? 1 : -1;
        }
        const prioDiff =
          TOPIC_ATTENTION_PRIORITY[b.attentionStatus] -
          TOPIC_ATTENTION_PRIORITY[a.attentionStatus];
        if (prioDiff !== 0) return prioDiff;
        if (b.lastActivityAt !== a.lastActivityAt) {
          return b.lastActivityAt - a.lastActivityAt;
        }
        if (!routeCanvasId) {
          const primaryDiff =
            Number(b.canvasId === canvasId) - Number(a.canvasId === canvasId);
          if (primaryDiff !== 0) return primaryDiff;
        }
        return a.title.localeCompare(b.title);
      });

      return {
        visibleSpaces: entries,
        hiddenSpacesCount: hiddenCount,
        nonHiddenSpaceIds: nonHiddenIds,
      };
    }, [
      activeTabTarget,
      agentsOnly,
      canvasId,
      canvasTitle,
      hiddenCanvasIds,
      geometryBySpace,
      isFilterActive,
      nodeKeys,
      openTabCanvasIds,
      pooledDocuments,
      primaryCanWrite,
      primaryEdges,
      primaryNodes,
      remoteSpaces,
      routeCanvasId,
      selectedKeys,
      showHiddenSpaces,
      showMissingOnly,
      spaceSummaries,
      spaceTitles,
      snapshotCache,
      topicMruState,
      t,
    ]);

  const reconciledTopicMruState = reconcileStudioTopicMruState(
    topicMruState,
    visibleSpaces,
    activeTabTarget,
  );
  if (reconciledTopicMruState !== topicMruState) {
    setTopicMruState(reconciledTopicMruState);
  }

  const nonHiddenVisibleCount = useMemo(
    () => visibleSpaces.filter((s) => !s.isHidden).length,
    [visibleSpaces],
  );

  const getDefaultSpaceCollapsed = useCallback(
    (entry: StudioSpaceEntry): boolean => {
      if (routeCanvasId) return entry.canvasId !== routeCanvasId;
      return (
        entry.isHidden ||
        !(
          entry.canvasId === canvasId ||
          entry.canvasId === activeTabCanvasId ||
          entry.attentionStatus !== 'idle' ||
          nonHiddenVisibleCount === 1
        )
      );
    },
    [activeTabCanvasId, canvasId, nonHiddenVisibleCount, routeCanvasId],
  );

  const isSpaceCollapsed = useCallback(
    (entry: StudioSpaceEntry): boolean =>
      collapseOverrides[`space:${entry.canvasId}`] ??
      getDefaultSpaceCollapsed(entry),
    [collapseOverrides, getDefaultSpaceCollapsed],
  );

  useEffect(() => {
    const ids = new Set(
      visibleSpaces
        .filter((entry) => entry.isLoaded && !isSpaceCollapsed(entry))
        .map((entry) => entry.canvasId),
    );
    setGeometrySpaceIds((previous) =>
      previous.size === ids.size &&
      Array.from(ids).every((id) => previous.has(id))
        ? previous
        : ids,
    );
  }, [isSpaceCollapsed, visibleSpaces]);

  const isSubSectionCollapsed = useCallback(
    (spaceId: string, sectionId: string, defaultCollapsed = false): boolean => {
      const key = `sub:${spaceId}:${sectionId}`;
      return collapseOverrides[key] ?? defaultCollapsed;
    },
    [collapseOverrides],
  );

  const toggleCollapseKey = useCallback(
    (key: string, defaultCollapsed: boolean) => {
      setCollapseOverrides((prev) => ({
        ...prev,
        [key]: !(prev[key] ?? defaultCollapsed),
      }));
    },
    [],
  );

  const toggleAgentAttachments = useCallback(
    (spaceId: string, agentId: string) =>
      toggleCollapseKey(
        `sub:${spaceId}:${agentSectionPrefix}${agentId}`,
        agentsOnly,
      ),
    [agentSectionPrefix, agentsOnly, toggleCollapseKey],
  );

  // Retain pooled documents for all currently expanded non-primary Space rows.
  const expandedPooledSpaceKey = useMemo(() => {
    if (!isContentMounted || isCollapsed) return '';
    return visibleSpaces
      .filter(
        (entry) => entry.canvasId !== canvasId && !isSpaceCollapsed(entry),
      )
      .map((entry) => entry.canvasId)
      .sort()
      .join('\n');
  }, [
    canvasId,
    isCollapsed,
    isContentMounted,
    isSpaceCollapsed,
    visibleSpaces,
  ]);

  useEffect(() => {
    if (!expandedPooledSpaceKey) return;
    const ids = expandedPooledSpaceKey.split('\n').filter(Boolean);
    const releases = ids.map(retainSpaceDocument);
    for (const id of ids) {
      void ensureSpaceLoaded(id);
    }
    return () => {
      for (const release of releases) release();
    };
  }, [expandedPooledSpaceKey, workspaceId]);

  // Prune Studio multi-selection when the selected Space's nodes change.
  const selectedSpaceEntry = useMemo(
    () =>
      studioSelectedCanvasId
        ? visibleSpaces.find((s) => s.canvasId === studioSelectedCanvasId)
        : undefined,
    [studioSelectedCanvasId, visibleSpaces],
  );

  useEffect(() => {
    if (!selectedSpaceEntry || !selectedSpaceEntry.isLoaded) return;
    useSidebarSelectionStore
      .getState()
      .pruneToNodeIds(
        selectedSpaceEntry.canvasId,
        new Set(selectedSpaceEntry.nodeById.keys()),
      );
  }, [selectedSpaceEntry]);

  const getSectionRows = useCallback(
    (
      entry: StudioSpaceEntry,
      sectionId: string,
      nodeIds: string[],
      depth: number,
    ) =>
      buildStudioTopicRows({
        canvasId: entry.canvasId,
        sectionId,
        nodeIds,
        nodeById: entry.nodeById,
        attachmentsByAgent: entry.snapshot?.attachmentsByAgent ?? new Map(),
        geometry: geometryBySpace.get(entry.canvasId),
        projection: entry.attachments,
        depth,
        isCollapsed: (agentId) =>
          isSubSectionCollapsed(
            entry.canvasId,
            `${agentSectionPrefix}${agentId}`,
            agentsOnly,
          ),
      }),
    [agentSectionPrefix, agentsOnly, geometryBySpace, isSubSectionCollapsed],
  );

  const orderedRowsBySpace = useMemo(() => {
    const map = new Map<string, StudioTopicRow[]>();
    for (const entry of visibleSpaces) {
      if (!entry.snapshot || isSpaceCollapsed(entry)) {
        map.set(entry.canvasId, []);
        continue;
      }
      const ordered: StudioTopicRow[] = [];
      for (const item of entry.snapshot.workingItems) {
        if (item.kind === 'cluster') {
          if (
            item.cluster.nodeIds.length > 0 &&
            !isSubSectionCollapsed(
              entry.canvasId,
              item.cluster.id,
              Boolean(item.cluster.isInstruction),
            )
          ) {
            ordered.push(
              ...getSectionRows(
                entry,
                item.cluster.id,
                item.cluster.nodeIds,
                2,
              ),
            );
          }
        } else {
          ordered.push(...getSectionRows(entry, 'promoted', [item.nodeId], 1));
        }
      }
      if (
        entry.snapshot.idleStandaloneAgentIds.length > 0 &&
        !isSubSectionCollapsed(entry.canvasId, 'standalone-agents', false)
      ) {
        ordered.push(
          ...getSectionRows(
            entry,
            'standalone-agents',
            entry.snapshot.idleStandaloneAgentIds,
            2,
          ),
        );
      }
      for (const cluster of entry.snapshot.instructionClusters) {
        if (
          cluster.nodeIds.length > 0 &&
          !isSubSectionCollapsed(
            entry.canvasId,
            cluster.id,
            Boolean(cluster.isInstruction),
          )
        ) {
          ordered.push(
            ...getSectionRows(entry, cluster.id, cluster.nodeIds, 2),
          );
        }
      }
      if (
        entry.snapshot.unclusteredNodeIds.length > 0 &&
        !isSubSectionCollapsed(entry.canvasId, 'unclustered', false)
      ) {
        ordered.push(
          ...getSectionRows(
            entry,
            'unclustered',
            entry.snapshot.unclusteredNodeIds,
            2,
          ),
        );
      }
      map.set(entry.canvasId, ordered);
    }
    return map;
  }, [getSectionRows, isSpaceCollapsed, isSubSectionCollapsed, visibleSpaces]);

  const orderedVisibleIdsBySpace = useMemo(
    () =>
      new Map(
        Array.from(orderedRowsBySpace, ([id, rows]) => [
          id,
          rows.map((row) => row.nodeId),
        ]),
      ),
    [orderedRowsBySpace],
  );

  const getActiveNodeIdForSpace = useCallback(
    (entry: StudioSpaceEntry): string | null => {
      if (activeTabTarget?.canvasId !== entry.canvasId) return null;
      return getActiveNodeId(activeTabTarget, entry.nodes);
    },
    [activeTabTarget],
  );

  const renameSpaceRow = useCallback(
    async (targetCanvasId: string, nextName: string): Promise<boolean> => {
      if (!targetCanvasId || isBubble) return false;
      const result = await renameSpaceTitle(
        targetCanvasId,
        nextName,
        useWorkspaceStore.getState().spaceTitles[targetCanvasId] ?? null,
      );
      if (!result.ok) {
        toast(t(SPACE_ROW_RENAME_ERROR_KEY[result.reason]), {
          tone: 'warning',
        });
      }
      return result.ok;
    },
    [isBubble, t],
  );

  const getNodeLabel = useCallback(
    (node: Node): string =>
      resolveNodeListLabel(
        node,
        spaceTitles,
        t('spacePreview.untitledSpace'),
      ).trim() || t('topics.untitled'),
    [spaceTitles, t],
  );

  const activeAgents = useMemo(() => {
    const agents: StudioActiveAgent[] = [];
    for (const entry of visibleSpaces) {
      if (entry.isHidden) continue;
      const agentNodes = getEntryAgentNodes(entry);
      const activeNodeId = getActiveNodeId(activeTabTarget, agentNodes);
      for (const node of agentNodes) {
        if (typeof node.data.threadId !== 'string' || !node.data.threadId) {
          continue;
        }
        const status = getTopicAgentAttentionStatus(node.data);
        const latch = topicMruState.latchedAgent;
        const isLatched =
          latch?.canvasId === entry.canvasId && latch.nodeId === node.id;
        agents.push({
          canvasId: entry.canvasId,
          spaceTitle: entry.title,
          node,
          label: getNodeLabel(node),
          status,
          sortStatus: isLatched ? maxAttention(status, latch.status) : status,
          sortActivityAt: isLatched
            ? latch.sortActivityAt
            : Math.max(
                getNodeLastActivityAt(node.data),
                topicMruState.viewedAtByCanvas[entry.canvasId]?.[node.id] ?? 0,
              ),
          isSelected:
            activeTabTarget?.canvasId === entry.canvasId &&
            activeNodeId === node.id,
          canWrite: entry.isLoaded && entry.canWrite,
        });
      }
    }
    return agents;
  }, [activeTabTarget, getNodeLabel, topicMruState, visibleSpaces]);

  const handleRenameNode = useCallback(
    (
      entry: StudioSpaceEntry,
      node: Node,
      nextName: string,
    ): boolean | Promise<boolean> => {
      if (node.type === 'spacePreview') {
        const targetId = getSpacePreviewTargetId(node);
        if (!targetId) return false;
        return renameSpaceRow(targetId, nextName);
      }
      if (entry.canvasId === canvasId) {
        return primaryTryRename('node', node.id, nextName);
      }
      return tryRenameSpaceNode(entry.canvasId, node.id, nextName);
    },
    [canvasId, primaryTryRename, renameSpaceRow],
  );

  const activateSpaceNode = useCallback(
    (entry: StudioSpaceEntry, node: Node, permanent: boolean) => {
      useSidebarSelectionStore
        .getState()
        .setSelection(entry.canvasId, null, node.id);

      if (node.type === 'spacePreview') {
        const targetCanvasId = getSpacePreviewTargetId(node);
        openSpaceShortcutTarget({
          targetCanvasId,
          entryNodeId: node.id,
          sourceCanvasId: entry.canvasId,
          workspaceId,
        });
      } else if (node.type === 'question') {
        const threadId = node.data.threadId;
        if (typeof threadId === 'string' && threadId) {
          const tabId = openPreviewNode(node.id, {
            canvasId: entry.canvasId,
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
          canvasId: entry.canvasId,
          transient: !permanent,
          userInitiated: true,
        });
      } else {
        toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
      }

      if (isMobileViewport()) {
        usePanelStore.getState().setLeftCollapsed(true);
      }
    },
    [t, workspaceId],
  );

  const focusTopicRow = useCallback((rowId: string) => {
    const rows =
      topicsTreeRef.current?.querySelectorAll<HTMLElement>('[data-topic-row]');
    for (const row of rows ?? []) {
      if (row.dataset.topicRow === rowId) {
        row.focus();
        return;
      }
    }
  }, []);
  const rangeAnchor = useRef<{ canvasId: string; rowId: string } | null>(null);
  const focusedOccurrence = useRef<{
    canvasId: string;
    row: StudioTopicRow;
    element: HTMLElement;
  } | null>(null);
  useEffect(() => {
    const focused = focusedOccurrence.current;
    if (!focused || focused.element.isConnected) return;
    if (document.activeElement && document.activeElement !== document.body)
      return;
    const rows = orderedRowsBySpace.get(focused.canvasId) ?? [];
    const replacement =
      rows.find((row) => row.id === focused.row.id) ??
      rows.find((row) => row.nodeId === focused.row.nodeId) ??
      rows.find((row) => row.id === focused.row.parentId) ??
      rows[0];
    focusedOccurrence.current = null;
    if (replacement) focusTopicRow(replacement.id);
    else {
      const spaces =
        topicsTreeRef.current?.querySelectorAll<HTMLElement>(
          '[data-topic-space]',
        );
      for (const space of spaces ?? []) {
        if (space.dataset.topicSpace === focused.canvasId) {
          space.focus();
          break;
        }
      }
    }
  }, [focusTopicRow, orderedRowsBySpace]);

  const activateGlobalAgent = useCallback(
    (agent: StudioActiveAgent) => {
      const entry = visibleSpaces.find(
        (space) => space.canvasId === agent.canvasId,
      );
      if (!entry) return;
      if (entry.isLoaded) {
        activateSpaceNode(entry, agent.node, true);
      } else {
        const threadId = agent.node.data.threadId;
        if (typeof threadId !== 'string' || !threadId) return;
        useSidebarSelectionStore
          .getState()
          .setSelection(entry.canvasId, null, agent.node.id);
        openSpaceConversation(entry.canvasId, agent.node.id, threadId);
        if (isMobileViewport()) {
          usePanelStore.getState().setLeftCollapsed(true);
        }
      }
    },
    [activateSpaceNode, visibleSpaces],
  );

  const openSpaceInCanvas = useCallback(
    (targetCanvasId: string) => {
      navigate(buildSpacePath(targetCanvasId, 'canvas'), {
        state: canvasId ? { returnToSpace: canvasId, workspaceId } : undefined,
      });
      if (isMobileViewport()) {
        usePanelStore.getState().setLeftCollapsed(true);
      }
    },
    [canvasId, navigate, workspaceId],
  );

  const renderSpaceNodeRow = useCallback(
    (entry: StudioSpaceEntry, row: StudioTopicRow) => {
      const node = entry.nodeById.get(row.nodeId);
      if (!node) return null;

      const orderedRows = orderedRowsBySpace.get(entry.canvasId) ?? [];
      const orderedVisibleIds =
        orderedVisibleIdsBySpace.get(entry.canvasId) ?? [];
      const activeNodeId = getActiveNodeIdForSpace(entry);
      const hasExplicitForSpace =
        studioSelectedCanvasId === entry.canvasId && studioSelectedIds !== null;

      const explicitSet = hasExplicitForSpace
        ? new Set(
            (studioSelectedIds ?? []).filter((id) => entry.nodeById.has(id)),
          )
        : null;
      const selectedIdSet =
        explicitSet !== null
          ? explicitSet
          : activeNodeId && entry.nodeById.has(activeNodeId)
            ? new Set([activeNodeId])
            : new Set<string>();

      const isSelected = selectedIdSet.has(node.id);
      const activateRow = (permanent: boolean) => {
        rangeAnchor.current = { canvasId: entry.canvasId, rowId: row.id };
        activateSpaceNode(entry, node, permanent);
      };
      const isBatchSelected =
        explicitSet !== null && explicitSet.size > 1 && isSelected;
      const shortcutTargetId =
        node.type === 'spacePreview' ? getSpacePreviewTargetId(node) : '';
      const canRename =
        node.type === 'spacePreview'
          ? !isBubble &&
            Boolean(shortcutTargetId) &&
            Object.hasOwn(spaceTitles, shortcutTargetId)
          : entry.canWrite;

      return (
        <TreeRowItem
          key={row.id}
          depth={row.depth}
          role="treeitem"
          tabIndex={0}
          aria-selected={isSelected}
          data-testid={`topic-node-${node.id}`}
          data-topic-row={row.id}
          onFocus={(event) => {
            if (event.target !== event.currentTarget) return;
            focusedOccurrence.current = {
              canvasId: entry.canvasId,
              row,
              element: event.currentTarget,
            };
          }}
          aria-expanded={row.attachmentCount > 0 ? !row.collapsed : undefined}
          isCollapsible={row.attachmentCount > 0}
          isCollapsed={row.collapsed}
          onToggleCollapse={() =>
            toggleAgentAttachments(entry.canvasId, node.id)
          }
          icon={<LayerNodeIcon node={node} />}
          label={getNodeLabel(node)}
          isSelected={isSelected}
          draggable
          onDragStart={(event) => {
            const dragIds = isBatchSelected
              ? resolveOrderedSidebarBatchIds(
                  orderedVisibleIds,
                  selectedIdSet,
                  node.id,
                )
              : [node.id];
            writeChatNodesDragData(event.dataTransfer, {
              canvasId: entry.canvasId,
              nodeIds: dragIds,
            });
          }}
          editable={canRename}
          onRename={(nextName) => handleRenameNode(entry, node, nextName)}
          onClick={(event) => {
            event.stopPropagation();
            const isShift = event.shiftKey;
            const isMulti = event.metaKey || event.ctrlKey;
            if (!isShift && !isMulti) {
              activateRow(false);
              return;
            }
            const studioState = useSidebarSelectionStore.getState();
            if (
              studioState.selectedIds?.length &&
              studioState.canvasId !== entry.canvasId
            ) {
              toast(t('moveSelection.sameSpaceSelectionOnly'), {
                tone: 'warning',
              });
              return;
            }
            const sameSpaceExplicit =
              studioState.canvasId === entry.canvasId &&
              studioState.selectedIds !== null;
            const seedIds =
              activeNodeId && entry.nodeById.has(activeNodeId)
                ? [activeNodeId]
                : [];
            const currentSelectedIds = sameSpaceExplicit
              ? (studioState.selectedIds ?? [])
              : seedIds;
            const currentAnchor =
              (studioState.canvasId === entry.canvasId
                ? studioState.anchorId
                : null) ??
              seedIds[0] ??
              null;
            const anchorRow =
              rangeAnchor.current?.canvasId === entry.canvasId
                ? orderedRows.find(
                    (candidate) =>
                      candidate.id === rangeAnchor.current?.rowId &&
                      candidate.nodeId === currentAnchor,
                  )
                : undefined;
            const next =
              isShift && anchorRow
                ? resolveSidebarMultiSelection({
                    orderedVisibleIds: orderedRows.map(
                      (candidate) => candidate.id,
                    ),
                    currentSelectedIds: orderedRows
                      .filter((candidate) =>
                        currentSelectedIds.includes(candidate.nodeId),
                      )
                      .map((candidate) => candidate.id),
                    anchorId: anchorRow.id,
                    clickedId: row.id,
                    shiftKey: true,
                    modKey: isMulti,
                  })
                : resolveSidebarMultiSelection({
                    orderedVisibleIds,
                    currentSelectedIds,
                    anchorId: currentAnchor,
                    clickedId: node.id,
                    shiftKey: isShift,
                    modKey: isMulti,
                  });
            if (isShift && anchorRow) {
              const byRowId = new Map(
                orderedRows.map((candidate) => [
                  candidate.id,
                  candidate.nodeId,
                ]),
              );
              next.selectedIds = Array.from(
                new Set([
                  ...(isMulti ? currentSelectedIds : []),
                  ...next.selectedIds
                    .map((id) => byRowId.get(id))
                    .filter((id): id is string => id !== undefined),
                ]),
              );
              next.anchorId = anchorRow.nodeId;
            } else {
              rangeAnchor.current = { canvasId: entry.canvasId, rowId: row.id };
            }
            studioState.setSelection(
              entry.canvasId,
              next.selectedIds,
              next.anchorId,
            );
          }}
          onDoubleClick={() => activateRow(true)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              activateRow(false);
              return;
            }
            if (
              event.key === 'Escape' &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey
            ) {
              const studioState = useSidebarSelectionStore.getState();
              if (studioState.selectedIds !== null) {
                event.preventDefault();
                studioState.clearSelection();
              }
              return;
            }
            if (
              (event.key === 'Delete' || event.key === 'Backspace') &&
              !event.nativeEvent.isComposing &&
              !event.altKey &&
              !event.ctrlKey
            ) {
              if (!entry.canWrite) return;
              const studioState = useSidebarSelectionStore.getState();
              if (
                studioState.canvasId === entry.canvasId &&
                studioState.selectedIds !== null &&
                studioState.selectedIds.length > 0
              ) {
                event.preventDefault();
                const deletable = filterDeletableSidebarNodeIds(
                  entry.nodes,
                  studioState.selectedIds,
                );
                if (deletable.length > 0) {
                  if (entry.canvasId === canvasId) {
                    useCanvasStore.getState().deleteNodes(deletable);
                  } else {
                    deleteSpaceNodes(entry.canvasId, deletable);
                  }
                  studioState.clearSelection();
                }
              }
              return;
            }
            const idx = orderedRows.findIndex(
              (candidate) => candidate.id === row.id,
            );
            if (idx < 0) return;
            if (event.key === 'ArrowRight' && row.attachmentCount > 0) {
              event.preventDefault();
              if (row.collapsed) {
                toggleAgentAttachments(entry.canvasId, node.id);
              } else if (orderedRows[idx + 1]?.parentId === row.id) {
                focusTopicRow(orderedRows[idx + 1].id);
              }
              return;
            }
            if (event.key === 'ArrowLeft') {
              if (row.attachmentCount > 0 && !row.collapsed) {
                event.preventDefault();
                toggleAgentAttachments(entry.canvasId, node.id);
              } else if (row.parentId) {
                event.preventDefault();
                focusTopicRow(row.parentId);
              }
              return;
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              if (idx < orderedRows.length - 1) {
                focusTopicRow(orderedRows[idx + 1].id);
              }
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              if (idx > 0) {
                focusTopicRow(orderedRows[idx - 1].id);
              }
            }
          }}
          onMenuOpenChange={(open) => {
            if (!open) return;
            const studioState = useSidebarSelectionStore.getState();
            if (
              studioState.canvasId === entry.canvasId &&
              studioState.selectedIds !== null &&
              !studioState.selectedIds.includes(node.id)
            ) {
              studioState.setSelection(entry.canvasId, [node.id], node.id);
            } else if (
              studioState.canvasId !== entry.canvasId &&
              studioState.selectedIds !== null
            ) {
              studioState.setSelection(entry.canvasId, [node.id], node.id);
            }
          }}
          renderMenuItems={
            isBatchSelected
              ? entry.canWrite
                ? ({ closeMenu, anchorElement }) => (
                    <BatchNodeActionMenuItems
                      nodeIds={resolveOrderedSidebarBatchIds(
                        orderedVisibleIds,
                        selectedIdSet,
                      )}
                      canvasId={entry.canvasId}
                      canWrite={entry.canWrite}
                      anchorElement={anchorElement}
                      onSelectAction={closeMenu}
                      onAfterDelete={() =>
                        useSidebarSelectionStore.getState().clearSelection()
                      }
                    />
                  )
                : undefined
              : ({ closeMenu, anchorElement, startRename }) => (
                  <NodeActionMenuItems
                    node={node}
                    canvasId={entry.canvasId}
                    canWrite={entry.canWrite}
                    surface="sidebar"
                    anchorElement={anchorElement}
                    onRequestRename={canRename ? startRename : undefined}
                    onSelectAction={closeMenu}
                  />
                )
          }
        />
      );
    },
    [
      activateSpaceNode,
      canvasId,
      focusTopicRow,
      getActiveNodeIdForSpace,
      getNodeLabel,
      handleRenameNode,
      isBubble,
      orderedRowsBySpace,
      orderedVisibleIdsBySpace,
      spaceTitles,
      studioSelectedCanvasId,
      studioSelectedIds,
      toggleAgentAttachments,
      t,
    ],
  );

  const renderSpaceSubSection = useCallback(
    (
      entry: StudioSpaceEntry,
      sectionId: string,
      title: string,
      nodeIds: string[],
      attentionStatus: TopicAttentionStatus = 'idle',
      cluster?: TopicCluster,
    ) => {
      if (
        !nodeIds.some(
          (id) => entry.nodeById.has(id) && !entry.attachments.attached.has(id),
        )
      )
        return null;
      const defaultCollapsed = Boolean(cluster?.isInstruction);
      const sectionCollapsed = isSubSectionCollapsed(
        entry.canvasId,
        sectionId,
        defaultCollapsed,
      );
      const clusterActionNodeIds = cluster
        ? entry.nodeById.has(cluster.anchorNodeId)
          ? Array.from(new Set([cluster.anchorNodeId, ...cluster.nodeIds]))
          : cluster.nodeIds
        : [];
      const showClusterMenu =
        Boolean(cluster) && entry.canWrite && clusterActionNodeIds.length > 0;
      const collapseKey = `sub:${entry.canvasId}:${sectionId}`;

      return (
        <div
          key={`${entry.canvasId}:${sectionId}`}
          className="mb-0.5"
          data-testid={`topic-section-${sectionId}`}
        >
          <TreeRowItem
            depth={1}
            role="treeitem"
            aria-expanded={!sectionCollapsed}
            icon={
              <SectionHeaderIcon
                icon={<FolderTree size={14} className="h-3.5! w-3.5!" />}
                attentionStatus={attentionStatus}
              />
            }
            label={`${title} (${nodeIds.length})`}
            isCollapsible
            isCollapsed={sectionCollapsed}
            draggable={Boolean(cluster && nodeIds.length > 0)}
            onDragStart={
              cluster
                ? (event) => {
                    writeChatNodesDragData(event.dataTransfer, {
                      canvasId: entry.canvasId,
                      nodeIds,
                    });
                  }
                : undefined
            }
            onToggleCollapse={() =>
              toggleCollapseKey(collapseKey, defaultCollapsed)
            }
            onClick={() => toggleCollapseKey(collapseKey, defaultCollapsed)}
            renderMenuItems={
              showClusterMenu
                ? ({ closeMenu, anchorElement }) => (
                    <TopicClusterActionMenuItems
                      nodeIds={clusterActionNodeIds}
                      canvasId={entry.canvasId}
                      canWrite={entry.canWrite}
                      anchorElement={anchorElement}
                      onSelectAction={closeMenu}
                    />
                  )
                : undefined
            }
          />
          {!sectionCollapsed &&
            getSectionRows(entry, sectionId, nodeIds, 2).map((row) =>
              renderSpaceNodeRow(entry, row),
            )}
        </div>
      );
    },
    [
      getSectionRows,
      isSubSectionCollapsed,
      renderSpaceNodeRow,
      toggleCollapseKey,
    ],
  );

  const renderSpaceEntry = useCallback(
    (entry: StudioSpaceEntry) => {
      const defaultCollapsed = getDefaultSpaceCollapsed(entry);
      const spaceCollapsed = isSpaceCollapsed(entry);
      const collapseKey = `space:${entry.canvasId}`;
      const openSpaceLabel = t('topics.openSpace', { space: entry.title });

      const hasLoadedTopics = Boolean(
        entry.snapshot &&
        (entry.snapshot.clusters.length > 0 ||
          entry.snapshot.standaloneAgentIds.length > 0 ||
          entry.snapshot.unclusteredNodeIds.length > 0),
      );

      return (
        <div
          key={entry.canvasId}
          className={clsx('mb-1', entry.isHidden && 'opacity-70')}
          data-testid={`topic-space-group-${entry.canvasId}`}
        >
          <TreeRowItem
            depth={0}
            role="treeitem"
            tabIndex={0}
            aria-expanded={!spaceCollapsed}
            data-testid={`topic-space-${entry.canvasId}`}
            data-topic-space={entry.canvasId}
            icon={
              <SectionHeaderIcon
                icon={<SpaceSectionIcon size={14} className="h-3.5! w-3.5!" />}
                attentionStatus={entry.attentionStatus}
              />
            }
            label={entry.title}
            isCollapsible
            isCollapsed={spaceCollapsed}
            editable={entry.canWrite && !isBubble}
            onRename={(nextName) => renameSpaceRow(entry.canvasId, nextName)}
            onToggleCollapse={() =>
              toggleCollapseKey(collapseKey, defaultCollapsed)
            }
            onClick={() => toggleCollapseKey(collapseKey, defaultCollapsed)}
            trailing={
              <>
                {entry.isHidden && (
                  <span className="bg-hover text-fg-subtle rounded px-1.5 py-0.5 text-[10px] select-none">
                    {t('topics.hiddenBadge')}
                  </span>
                )}
                <Button
                  variant="ghost"
                  iconOnly
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    openSpaceInCanvas(entry.canvasId);
                  }}
                  className={clsx(
                    SIDEBAR_ROW_ACTION_CLASS,
                    'max-md:opacity-100',
                  )}
                  title={openSpaceLabel}
                  aria-label={openSpaceLabel}
                  data-testid={`topic-open-space-${entry.canvasId}`}
                >
                  <ArrowUpRight />
                </Button>
              </>
            }
            renderMenuItems={({ closeMenu, startRename }) => (
              <>
                <DropdownMenuItem
                  icon={<ArrowUpRight />}
                  onClick={() => {
                    closeMenu();
                    openSpaceInCanvas(entry.canvasId);
                  }}
                >
                  {openSpaceLabel}
                </DropdownMenuItem>
                {entry.canWrite && (
                  <DropdownMenuItem
                    icon={<Pencil />}
                    shortcut="F2"
                    onClick={() => {
                      closeMenu();
                      startRename();
                    }}
                  >
                    {t('spacePreview.rename')}
                  </DropdownMenuItem>
                )}
                <div role="separator" className={MENU_SEPARATOR_CLASS} />
                {entry.isHidden ? (
                  <DropdownMenuItem
                    icon={<Eye />}
                    data-testid={`topic-unhide-space-${entry.canvasId}`}
                    onClick={() => {
                      closeMenu();
                      unhideSpace(entry.canvasId);
                    }}
                  >
                    {t('topics.unhideSpace')}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    icon={<EyeOff />}
                    data-testid={`topic-hide-space-${entry.canvasId}`}
                    onClick={() => {
                      closeMenu();
                      hideSpace(entry.canvasId);
                    }}
                  >
                    {t('topics.hideSpace')}
                  </DropdownMenuItem>
                )}
              </>
            )}
          />

          {!spaceCollapsed && (
            <div>
              {entry.isLoaded && entry.snapshot ? (
                hasLoadedTopics ? (
                  <>
                    {entry.snapshot.workingItems.map((item) =>
                      item.kind === 'cluster' ? (
                        renderSpaceSubSection(
                          entry,
                          item.cluster.id,
                          item.cluster.title || t('topics.untitled'),
                          item.cluster.nodeIds,
                          item.cluster.attentionStatus,
                          item.cluster,
                        )
                      ) : (
                        <div
                          key={`${entry.canvasId}:promoted:${item.nodeId}`}
                          className="mb-0.5"
                          data-testid={`topic-promoted-agent-${item.nodeId}`}
                        >
                          {getSectionRows(
                            entry,
                            'promoted',
                            [item.nodeId],
                            1,
                          ).map((row) => renderSpaceNodeRow(entry, row))}
                        </div>
                      ),
                    )}
                    {renderSpaceSubSection(
                      entry,
                      'standalone-agents',
                      t('topics.standaloneAgents'),
                      entry.snapshot.idleStandaloneAgentIds,
                      'idle',
                    )}
                    {entry.snapshot.instructionClusters.map((cluster) =>
                      renderSpaceSubSection(
                        entry,
                        cluster.id,
                        cluster.title || t('topics.untitled'),
                        cluster.nodeIds,
                        cluster.attentionStatus,
                        cluster,
                      ),
                    )}
                    {renderSpaceSubSection(
                      entry,
                      'unclustered',
                      t('topics.unclustered'),
                      entry.snapshot.unclusteredNodeIds,
                    )}
                  </>
                ) : (
                  <div className="text-fg-subtle py-1 pr-3 pl-7 text-xs select-none">
                    {showMissingOnly
                      ? t('topics.noMissingMatches')
                      : isFilterActive
                        ? t('topics.noMatches')
                        : t('topics.empty')}
                  </div>
                )
              ) : entry.remoteAgents.length > 0 ? (
                entry.remoteAgents.map((agent) => {
                  const isAgentSelected =
                    activeTabCanvasId === entry.canvasId &&
                    ((activeTabTarget?.kind === 'node' &&
                      activeTabTarget.nodeId === agent.nodeId) ||
                      ((activeTabTarget?.kind === 'chat' ||
                        activeTabTarget?.kind === 'conversation') &&
                        activeTabTarget.threadId === agent.threadId));
                  return (
                    <TreeRowItem
                      key={`${entry.canvasId}:${agent.threadId}`}
                      depth={1}
                      role="treeitem"
                      aria-selected={isAgentSelected}
                      data-testid={`topic-remote-agent-${entry.canvasId}-${agent.nodeId}`}
                      icon={
                        <LayerNodeIcon
                          node={{
                            type: 'question',
                            data: remoteAgentNodeData(agent),
                          }}
                        />
                      }
                      label={agent.title?.trim() || t('topics.untitled')}
                      isSelected={isAgentSelected}
                      onClick={() => {
                        const tabId = openSpaceConversation(
                          entry.canvasId,
                          agent.nodeId,
                          agent.threadId,
                        );
                        if (tabId) {
                          usePreviewWorkspaceStore
                            .getState()
                            .requestChatOpen(tabId, 'bottom');
                        }
                        if (isMobileViewport()) {
                          usePanelStore.getState().setLeftCollapsed(true);
                        }
                      }}
                    />
                  );
                })
              ) : entry.loadError ? (
                <div
                  className="text-danger flex items-center gap-2 py-1 pr-3 pl-7 text-xs select-none"
                  data-testid={`topic-space-load-error-${entry.canvasId}`}
                >
                  <span>{t('topics.loadSpaceFailed')}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void ensureSpaceLoaded(entry.canvasId, { force: true });
                    }}
                  >
                    {t('topics.retry')}
                  </Button>
                </div>
              ) : (
                <div className="text-fg-subtle py-1 pr-3 pl-7 text-xs select-none">
                  {entry.isLoading
                    ? t('topics.loadingSpace')
                    : t('topics.empty')}
                </div>
              )}
            </div>
          )}
        </div>
      );
    },
    [
      activeTabCanvasId,
      activeTabTarget,
      getDefaultSpaceCollapsed,
      getSectionRows,
      hideSpace,
      isBubble,
      isFilterActive,
      isSpaceCollapsed,
      openSpaceInCanvas,
      renderSpaceNodeRow,
      renderSpaceSubSection,
      renameSpaceRow,
      showMissingOnly,
      t,
      toggleCollapseKey,
      unhideSpace,
    ],
  );

  const hasAnyExpandedSpace = useMemo(
    () => visibleSpaces.some((entry) => !isSpaceCollapsed(entry)),
    [isSpaceCollapsed, visibleSpaces],
  );

  const toggleAllSpaces = useCallback(() => {
    const nextCollapsed = hasAnyExpandedSpace;
    setCollapseOverrides((prev) => {
      const next = { ...prev };
      for (const entry of visibleSpaces) {
        next[`space:${entry.canvasId}`] = nextCollapsed;
      }
      return next;
    });
  }, [hasAnyExpandedSpace, visibleSpaces]);

  const searchableCanvasIds = useMemo(
    () =>
      showHiddenSpaces
        ? visibleSpaces.map((s) => s.canvasId)
        : nonHiddenSpaceIds,
    [nonHiddenSpaceIds, showHiddenSpaces, visibleSpaces],
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      data-testid="canvas-topics-panel"
    >
      <div className="shrink-0 px-2 pb-1.5">
        <CanvasSearchInput
          closeOnUnmount={false}
          workspaceCanvasIds={searchableCanvasIds}
        />
      </div>
      <LayerFilterBar
        availableKeys={availableKeys}
        showSingleFilter={availableKeys.includes('question')}
        selectedKeys={selectedKeys}
        onToggleKey={toggleKey}
        hasAnyFrame={visibleSpaces.length > 0}
        hasAnyExpandedFrame={hasAnyExpandedSpace}
        onToggleAllFrames={toggleAllSpaces}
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
      {!isSearchActive && (
        <>
          <StudioActiveAgentsPanel
            agents={activeAgents}
            onActivate={activateGlobalAgent}
            onRename={(agent, name) => {
              const entry = visibleSpaces.find(
                (space) => space.canvasId === agent.canvasId,
              );
              return entry?.isLoaded && entry.canWrite
                ? handleRenameNode(entry, agent.node, name)
                : false;
            }}
            onMenuOpenChange={(agent, open) =>
              setActiveMenuSpace(
                open && workspaceId
                  ? { workspaceId, canvasId: agent.canvasId }
                  : null,
              )
            }
          />
          <div className="text-fg-muted shrink-0 px-3 pt-2 pb-1 text-xs font-medium">
            {t('topics.spaces')}
          </div>
        </>
      )}
      {isSearchActive ? (
        <CanvasSearchResults />
      ) : visibleSpaces.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4">
          <EmptyState message={t('topics.emptyWorkspace')} />
          {hiddenSpacesCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowHiddenSpaces(true)}
              data-testid="topics-toggle-hidden-spaces"
              className="text-fg-muted text-xs"
            >
              <Eye size={13} className="mr-1.5" />
              {t('topics.showHiddenSpaces', { count: hiddenSpacesCount })}
            </Button>
          )}
        </div>
      ) : (
        <div
          ref={topicsTreeRef}
          role="tree"
          aria-label={t('topics.title')}
          aria-multiselectable="true"
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1"
        >
          {visibleSpaces.map(renderSpaceEntry)}
          {hiddenSpacesCount > 0 && (
            <div className="border-edge-default mt-1 border-t px-2 pt-1.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowHiddenSpaces(!showHiddenSpaces)}
                data-testid="topics-toggle-hidden-spaces"
                className="text-fg-muted flex w-full items-center justify-start gap-1.5 px-2 text-xs font-normal"
              >
                {showHiddenSpaces ? (
                  <>
                    <EyeOff size={13} className="shrink-0" />
                    <span className="truncate">
                      {t('topics.hideHiddenSpaces')}
                    </span>
                  </>
                ) : (
                  <>
                    <Eye size={13} className="shrink-0" />
                    <span className="truncate">
                      {t('topics.showHiddenSpaces', {
                        count: hiddenSpacesCount,
                      })}
                    </span>
                  </>
                )}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
