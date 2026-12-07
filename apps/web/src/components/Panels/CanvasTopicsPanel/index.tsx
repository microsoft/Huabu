// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import {
  ArrowUpRight,
  Check,
  FolderTree,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  computeTopicClusters,
  getNodeLastActivityAt,
  getTopicAgentAttentionStatus,
  TOPIC_ATTENTION_PRIORITY,
  type SpaceCardAgent,
  type TopicAttentionStatus,
  type TopicCluster,
  type TopicWorkingItem,
  type WorkspaceActiveAgentSpace,
} from '@huabu/shared';

import { hasNodePreview } from '@/components/Nodes/previews';
import {
  canRenameSpacePreviewNode,
  getSpacePreviewTargetId,
  openSpaceShortcutTarget,
  renameSpaceShortcutTarget,
  resolveSpacePreviewTitle,
} from '@/components/Nodes/spacePreview/spaceShortcutActions';
import { getNodeIcon } from '@/config/nodeIcons';
import { resolvePreferredSpacePath } from '@/hooks/usePreferredSpacePath';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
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
import { writeChatNodesDragData } from '@/utils/io/chatNodeDrop';
import {
  buildSpacePath,
  isMobileViewport,
  parseSpaceRoute,
} from '@/utils/spaceRoute';

import { useWorkspaceActiveAgents } from './useWorkspaceActiveAgents';
import { Button } from '../../Common/Button';
import { DropdownMenuItem } from '../../Common/DropdownMenu';
import { EmptyState } from '../../Common/EmptyState';
import {
  MENU_CHECK_CLASS,
  MENU_SECTION_LABEL_CLASS,
} from '../../Common/menuStyles';
import { toast } from '../../Common/Toast';
import { CanvasSearchInput } from '../CanvasLayerPanel/CanvasSearchInput';
import { CanvasSearchResults } from '../CanvasLayerPanel/CanvasSearchResults';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TopicAttentionDot } from '../CanvasLayerPanel/QuestionStatusDot';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import {
  NodeActionMenuItems,
  TopicClusterActionMenuItems,
} from '../NodeActionMenuItems';
import { SidebarPanel } from '../SidebarPanel';
import { SIDEBAR_ROW_ACTION_CLASS } from '../sidebarRowStyles';

import type { Node } from '@xyflow/react';

const SpaceSectionIcon = getNodeIcon('spacePreview');

const OTHER_SPACES_IDLE_LIMITS = [5, 10, 20] as const;
type OtherSpacesIdleLimit = (typeof OTHER_SPACES_IDLE_LIMITS)[number];
const DEFAULT_OTHER_SPACES_IDLE_LIMIT: OtherSpacesIdleLimit = 5;
const OTHER_SPACES_IDLE_LIMIT_STORAGE_KEY = 'huabu:topics:otherSpacesIdleLimit';

function readStoredOtherSpacesIdleLimit(): OtherSpacesIdleLimit {
  try {
    const raw = Number(
      window.localStorage.getItem(OTHER_SPACES_IDLE_LIMIT_STORAGE_KEY),
    );
    if (raw === 5 || raw === 10 || raw === 20) {
      return raw;
    }
  } catch {
    // Ignore unavailable storage environments.
  }
  return DEFAULT_OTHER_SPACES_IDLE_LIMIT;
}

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

interface LatchedLocalItem {
  canvasId: string;
  nodeId: string;
  status: TopicAttentionStatus;
  sortActivityAt: number;
}

interface LatchedRemoteItem {
  key: string;
  item: RemoteActiveAgentItem;
  status: TopicAttentionStatus;
  sortActivityAt: number;
}

interface TopicMruState {
  seq: number;
  prevCanvasId: string | null;
  prevActiveNodeId: string | null;
  prevActiveRemoteKey: string | null;
  prevLiveStatusesByCanvas: Record<
    string,
    Record<string, TopicAttentionStatus>
  >;
  prevRemoteStatuses: Record<string, TopicAttentionStatus>;
  viewedAtByCanvas: Record<string, Record<string, number>>;
  remoteViewedAtByKey: Record<string, number>;
  latchedLocal: LatchedLocalItem | null;
  latchedRemote: LatchedRemoteItem | null;
  interactedRemoteByCanvas: Record<string, boolean>;
}

function createInitialTopicMruState(): TopicMruState {
  return {
    seq: 0,
    prevCanvasId: null,
    prevActiveNodeId: null,
    prevActiveRemoteKey: null,
    prevLiveStatusesByCanvas: {},
    prevRemoteStatuses: {},
    viewedAtByCanvas: {},
    remoteViewedAtByKey: {},
    latchedLocal: null,
    latchedRemote: null,
    interactedRemoteByCanvas: {},
  };
}

function shallowEqualStatusMap(
  a: Record<string, TopicAttentionStatus> | undefined,
  b: Record<string, TopicAttentionStatus>,
): boolean {
  if (!a) {
    return false;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of bKeys) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function reconcileTopicMruState(
  prev: TopicMruState,
  input: {
    canvasId: string | null;
    nodes: Node[];
    nodeById: Map<string, Node>;
    activePreviewNodeId: string | null;
    remoteSpaces: WorkspaceActiveAgentSpace[];
    activeRemoteKey: string | null;
  },
): TopicMruState {
  const canvasKey = input.canvasId || '__default__';
  let maxObservedActivity = 0;

  const currentLiveStatuses: Record<string, TopicAttentionStatus> = {};
  for (const node of input.nodes) {
    const act = getNodeLastActivityAt(node.data);
    if (act > maxObservedActivity) {
      maxObservedActivity = act;
    }
    if (node.type === 'question') {
      currentLiveStatuses[node.id] = getTopicAgentAttentionStatus(node.data);
    }
  }

  const currentRemoteStatuses: Record<string, TopicAttentionStatus> = {};
  const remoteItemByKey = new Map<string, RemoteActiveAgentItem>();
  for (const space of input.remoteSpaces) {
    if (space.canvasId === input.canvasId) {
      continue;
    }
    for (const agent of space.agents) {
      if (agent.status === 'unknown') {
        continue;
      }
      const key = `${space.canvasId}:${agent.threadId}`;
      const act = agent.lastActivityAt ?? 0;
      if (act > maxObservedActivity) {
        maxObservedActivity = act;
      }
      currentRemoteStatuses[key] = remoteStatusToAttention(agent.status);
      remoteItemByKey.set(key, {
        canvasId: space.canvasId,
        spaceTitle: space.title,
        spaceUpdatedAt: space.updatedAt,
        agent,
      });
    }
  }

  let nextSeq = prev.seq;
  let changed = false;
  const bumpSeq = (): number => {
    nextSeq = Math.max(Date.now(), maxObservedActivity + 1, nextSeq + 1);
    changed = true;
    return nextSeq;
  };

  let nextViewedAtByCanvas = prev.viewedAtByCanvas;
  const setLocalViewedAt = (targetCanvasKey: string, nodeId: string) => {
    const ts = bumpSeq();
    if (nextViewedAtByCanvas === prev.viewedAtByCanvas) {
      nextViewedAtByCanvas = { ...prev.viewedAtByCanvas };
    }
    nextViewedAtByCanvas[targetCanvasKey] = {
      ...nextViewedAtByCanvas[targetCanvasKey],
      [nodeId]: ts,
    };
  };

  let nextRemoteViewedAt = prev.remoteViewedAtByKey;
  const setRemoteViewedAt = (key: string) => {
    const ts = bumpSeq();
    if (nextRemoteViewedAt === prev.remoteViewedAtByKey) {
      nextRemoteViewedAt = { ...prev.remoteViewedAtByKey };
    }
    nextRemoteViewedAt[key] = ts;
  };

  let nextPrevLiveStatusesByCanvas = prev.prevLiveStatusesByCanvas;
  const prevLocalStatuses = prev.prevLiveStatusesByCanvas[canvasKey];
  if (!shallowEqualStatusMap(prevLocalStatuses, currentLiveStatuses)) {
    if (prevLocalStatuses) {
      for (const [nodeId, status] of Object.entries(currentLiveStatuses)) {
        const was = prevLocalStatuses[nodeId];
        if (was !== undefined && was !== 'idle' && status === 'idle') {
          setLocalViewedAt(canvasKey, nodeId);
        }
      }
    }
    nextPrevLiveStatusesByCanvas = {
      ...prev.prevLiveStatusesByCanvas,
      [canvasKey]: currentLiveStatuses,
    };
    changed = true;
  }

  let nextPrevRemoteStatuses = prev.prevRemoteStatuses;
  if (!shallowEqualStatusMap(prev.prevRemoteStatuses, currentRemoteStatuses)) {
    for (const [key, status] of Object.entries(currentRemoteStatuses)) {
      const was = prev.prevRemoteStatuses[key];
      if (was !== undefined && was !== 'idle' && status === 'idle') {
        setRemoteViewedAt(key);
      }
    }
    nextPrevRemoteStatuses = currentRemoteStatuses;
    changed = true;
  }

  let nextLatchedLocal = prev.latchedLocal;
  if (
    nextLatchedLocal &&
    (nextLatchedLocal.canvasId !== canvasKey ||
      nextLatchedLocal.nodeId !== input.activePreviewNodeId)
  ) {
    const releasedStatus =
      nextLatchedLocal.canvasId === canvasKey
        ? currentLiveStatuses[nextLatchedLocal.nodeId]
        : nextPrevLiveStatusesByCanvas[nextLatchedLocal.canvasId]?.[
            nextLatchedLocal.nodeId
          ];
    if (releasedStatus === 'idle') {
      setLocalViewedAt(nextLatchedLocal.canvasId, nextLatchedLocal.nodeId);
    }
    nextLatchedLocal = null;
    changed = true;
  }

  if (input.activePreviewNodeId) {
    const activeLiveStatus = currentLiveStatuses[input.activePreviewNodeId];
    if (activeLiveStatus && activeLiveStatus !== 'idle') {
      if (
        !nextLatchedLocal ||
        nextLatchedLocal.canvasId !== canvasKey ||
        nextLatchedLocal.nodeId !== input.activePreviewNodeId
      ) {
        const targetNode = input.nodeById.get(input.activePreviewNodeId);
        const rawAct = targetNode ? getNodeLastActivityAt(targetNode.data) : 0;
        const priorViewed =
          nextViewedAtByCanvas[canvasKey]?.[input.activePreviewNodeId] ?? 0;
        nextLatchedLocal = {
          canvasId: canvasKey,
          nodeId: input.activePreviewNodeId,
          status: activeLiveStatus,
          sortActivityAt: Math.max(rawAct, priorViewed),
        };
        changed = true;
      } else if (
        TOPIC_ATTENTION_PRIORITY[activeLiveStatus] >
        TOPIC_ATTENTION_PRIORITY[nextLatchedLocal.status]
      ) {
        nextLatchedLocal = {
          ...nextLatchedLocal,
          status: activeLiveStatus,
        };
        changed = true;
      }
    }
  }

  let nextLatchedRemote = prev.latchedRemote;
  if (nextLatchedRemote && nextLatchedRemote.key !== input.activeRemoteKey) {
    const releasedRemoteStatus =
      currentRemoteStatuses[nextLatchedRemote.key] ??
      prev.prevRemoteStatuses[nextLatchedRemote.key];
    if (releasedRemoteStatus === 'idle') {
      setRemoteViewedAt(nextLatchedRemote.key);
    }
    nextLatchedRemote = null;
    changed = true;
  }

  let nextInteractedRemote = prev.interactedRemoteByCanvas;
  if (input.activeRemoteKey) {
    if (!nextInteractedRemote[canvasKey]) {
      nextInteractedRemote = {
        ...nextInteractedRemote,
        [canvasKey]: true,
      };
      changed = true;
    }
    const remoteItem = remoteItemByKey.get(input.activeRemoteKey);
    const remoteLiveStatus =
      currentRemoteStatuses[input.activeRemoteKey] ?? 'idle';
    if (remoteItem && remoteLiveStatus !== 'idle') {
      if (
        !nextLatchedRemote ||
        nextLatchedRemote.key !== input.activeRemoteKey
      ) {
        nextLatchedRemote = {
          key: input.activeRemoteKey,
          item: remoteItem,
          status: remoteLiveStatus,
          sortActivityAt: Math.max(
            remoteItem.agent.lastActivityAt ?? 0,
            nextRemoteViewedAt[input.activeRemoteKey] ?? 0,
          ),
        };
        changed = true;
      } else if (
        TOPIC_ATTENTION_PRIORITY[remoteLiveStatus] >
        TOPIC_ATTENTION_PRIORITY[nextLatchedRemote.status]
      ) {
        nextLatchedRemote = {
          ...nextLatchedRemote,
          item: remoteItem,
          status: remoteLiveStatus,
        };
        changed = true;
      }
    }
  }

  if (
    prev.prevCanvasId !== canvasKey ||
    prev.prevActiveNodeId !== input.activePreviewNodeId ||
    prev.prevActiveRemoteKey !== input.activeRemoteKey
  ) {
    changed = true;
  }

  if (!changed) {
    return prev;
  }

  return {
    seq: nextSeq,
    prevCanvasId: canvasKey,
    prevActiveNodeId: input.activePreviewNodeId,
    prevActiveRemoteKey: input.activeRemoteKey,
    prevLiveStatusesByCanvas: nextPrevLiveStatusesByCanvas,
    prevRemoteStatuses: nextPrevRemoteStatuses,
    viewedAtByCanvas: nextViewedAtByCanvas,
    remoteViewedAtByKey: nextRemoteViewedAt,
    latchedLocal: nextLatchedLocal,
    latchedRemote: nextLatchedRemote,
    interactedRemoteByCanvas: nextInteractedRemote,
  };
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
  const tryRename = useCanvasStore((s) => s.tryRename);
  const canWrite = useCanvasStore(selectCanWriteCanvas);
  const rfInstance = useCanvasStore((s) => s.rfInstance);
  const canvasWrapper = useCanvasStore((s) => s.canvasWrapper);
  const isStudio = usePanelStore((s) => s.isStudio);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const worldCanvasId = useWorkspaceStore((s) => s.worldCanvasId);
  const spaceTitles = useWorkspaceStore((s) => s.spaceTitles);
  const activePreviewNodeId = usePreviewWorkspaceStore(selectActiveNodeId);
  const activeRemoteKey = usePreviewWorkspaceStore((state) => {
    const target = selectActiveTab(state)?.target;
    return target?.kind === 'conversation'
      ? `${target.canvasId}:${target.threadId}`
      : null;
  });
  const isSearchActive = useSearchStore((s) => s.query.length > 0);

  const canvasKey = canvasId || '__default__';
  const [collapseOverridesByCanvas, setCollapseOverridesByCanvas] = useState<
    Record<string, Record<string, boolean>>
  >(() => ({}));
  const [otherSpacesIdleLimit, setOtherSpacesIdleLimit] =
    useState<OtherSpacesIdleLimit>(readStoredOtherSpacesIdleLimit);
  const [mruState, setMruState] = useState<TopicMruState>(
    createInitialTopicMruState,
  );

  const handleSelectOtherSpacesIdleLimit = useCallback(
    (limit: OtherSpacesIdleLimit) => {
      setOtherSpacesIdleLimit(limit);
      try {
        window.localStorage.setItem(
          OTHER_SPACES_IDLE_LIMIT_STORAGE_KEY,
          String(limit),
        );
      } catch {
        // Ignore unavailable storage environments.
      }
    },
    [],
  );

  const nodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const remoteSpaces = useWorkspaceActiveAgents(
    canvasId || undefined,
    Boolean(isContentMounted && !isCollapsed && canvasId),
  );

  const reconciledMruState = reconcileTopicMruState(mruState, {
    canvasId,
    nodes,
    nodeById,
    activePreviewNodeId,
    remoteSpaces,
    activeRemoteKey,
  });
  if (reconciledMruState !== mruState) {
    setMruState(reconciledMruState);
  }
  const effectiveMruState = reconciledMruState;

  const sortStatusOverrides = useMemo(() => {
    if (
      !effectiveMruState.latchedLocal ||
      effectiveMruState.latchedLocal.canvasId !== canvasKey ||
      activePreviewNodeId !== effectiveMruState.latchedLocal.nodeId
    ) {
      return undefined;
    }
    return {
      [effectiveMruState.latchedLocal.nodeId]:
        effectiveMruState.latchedLocal.status,
    };
  }, [activePreviewNodeId, canvasKey, effectiveMruState.latchedLocal]);

  const sortActivityOverrides = useMemo(() => {
    const viewedMap = effectiveMruState.viewedAtByCanvas[canvasKey];
    const activeLatch =
      effectiveMruState.latchedLocal &&
      effectiveMruState.latchedLocal.canvasId === canvasKey &&
      activePreviewNodeId === effectiveMruState.latchedLocal.nodeId
        ? effectiveMruState.latchedLocal
        : null;
    if (!viewedMap && !activeLatch) {
      return undefined;
    }
    const overrides: Record<string, number> = {};
    let hasAny = false;
    if (viewedMap) {
      for (const [nodeId, viewedAt] of Object.entries(viewedMap)) {
        const node = nodeById.get(nodeId);
        if (!node) {
          continue;
        }
        overrides[nodeId] = Math.max(
          getNodeLastActivityAt(node.data),
          viewedAt,
        );
        hasAny = true;
      }
    }
    if (activeLatch) {
      overrides[activeLatch.nodeId] = activeLatch.sortActivityAt;
      hasAny = true;
    }
    return hasAny ? overrides : undefined;
  }, [
    activePreviewNodeId,
    canvasKey,
    effectiveMruState.latchedLocal,
    effectiveMruState.viewedAtByCanvas,
    nodeById,
  ]);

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
    return computeTopicClusters(nodes, edges, {
      sortStatusOverrides,
      sortActivityOverrides,
    });
  }, [
    edges,
    isContentMounted,
    nodes,
    sortActivityOverrides,
    sortStatusOverrides,
  ]);

  const { otherSpaceItems, otherSpacesAttentionStatus } = useMemo(() => {
    const candidates: Array<{
      item: RemoteActiveAgentItem;
      key: string;
      effectivePrio: number;
      effectiveActivityAt: number;
    }> = [];
    const seenKeys = new Set<string>();
    const latchedRemote = effectiveMruState.latchedRemote;
    const remoteViewedAt = effectiveMruState.remoteViewedAtByKey;

    for (const space of remoteSpaces) {
      if (space.canvasId === canvasId) {
        continue;
      }
      for (const agent of space.agents) {
        if (agent.status === 'unknown') {
          continue;
        }
        const key = `${space.canvasId}:${agent.threadId}`;
        seenKeys.add(key);
        const item: RemoteActiveAgentItem = {
          canvasId: space.canvasId,
          spaceTitle: space.title,
          spaceUpdatedAt: space.updatedAt,
          agent,
        };
        const liveAttention = remoteStatusToAttention(agent.status);
        const isLatched =
          latchedRemote !== null &&
          key === activeRemoteKey &&
          key === latchedRemote.key;
        const effectivePrio = isLatched
          ? Math.max(
              TOPIC_ATTENTION_PRIORITY[liveAttention],
              TOPIC_ATTENTION_PRIORITY[latchedRemote.status],
            )
          : TOPIC_ATTENTION_PRIORITY[liveAttention];
        const effectiveActivityAt = isLatched
          ? latchedRemote.sortActivityAt
          : Math.max(agent.lastActivityAt ?? 0, remoteViewedAt[key] ?? 0);
        candidates.push({
          item,
          key,
          effectivePrio,
          effectiveActivityAt,
        });
      }
    }

    if (
      latchedRemote &&
      latchedRemote.item.canvasId !== canvasId &&
      activeRemoteKey === latchedRemote.key &&
      !seenKeys.has(latchedRemote.key)
    ) {
      candidates.push({
        item: {
          ...latchedRemote.item,
          agent: {
            ...latchedRemote.item.agent,
            status: 'idle',
          },
        },
        key: latchedRemote.key,
        effectivePrio: TOPIC_ATTENTION_PRIORITY[latchedRemote.status],
        effectiveActivityAt: latchedRemote.sortActivityAt,
      });
    }

    candidates.sort((a, b) => {
      if (b.effectivePrio !== a.effectivePrio) {
        return b.effectivePrio - a.effectivePrio;
      }
      if (b.effectiveActivityAt !== a.effectiveActivityAt) {
        return b.effectiveActivityAt - a.effectiveActivityAt;
      }
      return b.item.spaceUpdatedAt - a.item.spaceUpdatedAt;
    });

    let idleIncluded = 0;
    const items: RemoteActiveAgentItem[] = [];
    for (const entry of candidates) {
      if (entry.effectivePrio > 0 || entry.key === activeRemoteKey) {
        items.push(entry.item);
        continue;
      }
      if (idleIncluded < otherSpacesIdleLimit) {
        idleIncluded += 1;
        items.push(entry.item);
      }
    }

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
    effectiveMruState.latchedRemote,
    effectiveMruState.remoteViewedAtByKey,
    otherSpacesIdleLimit,
    remoteSpaces,
  ]);

  const isSectionCollapsed = useCallback(
    (sectionId: string, defaultCollapsed = false): boolean => {
      const override = collapseOverridesByCanvas[canvasKey]?.[sectionId];
      return override ?? defaultCollapsed;
    },
    [canvasKey, collapseOverridesByCanvas],
  );

  const toggleSection = useCallback(
    (sectionId: string, defaultCollapsed = false) => {
      setCollapseOverridesByCanvas((prev) => {
        const current = prev[canvasKey]?.[sectionId] ?? defaultCollapsed;
        return {
          ...prev,
          [canvasKey]: {
            ...prev[canvasKey],
            [sectionId]: !current,
          },
        };
      });
    },
    [canvasKey],
  );

  const getNodeLabel = useCallback(
    (node: Node): string => {
      if (node.type === 'spacePreview') {
        return resolveSpacePreviewTitle(
          node,
          spaceTitles,
          t('spacePreview.untitledSpace'),
        );
      }
      const raw =
        typeof node.data.label === 'string' ? node.data.label.trim() : '';
      return raw || t('topics.untitled');
    },
    [spaceTitles, t],
  );

  const handleRenameNode = useCallback(
    (node: Node, nextName: string): boolean | Promise<boolean> => {
      if (node.type === 'spacePreview') {
        const targetId = getSpacePreviewTargetId(node);
        if (!targetId) {
          return false;
        }
        return renameSpaceShortcutTarget(targetId, nextName);
      }
      return tryRename('node', node.id, nextName);
    },
    [tryRename],
  );

  const activateNode = useCallback(
    (node: Node, permanent: boolean) => {
      if (node.type === 'question') {
        const preStatus = getTopicAgentAttentionStatus(node.data);
        if (preStatus !== 'idle') {
          setMruState((prev) => {
            let nextSeq = prev.seq;
            let nextViewedAtByCanvas = prev.viewedAtByCanvas;
            if (
              prev.latchedLocal &&
              (prev.latchedLocal.canvasId !== canvasKey ||
                prev.latchedLocal.nodeId !== node.id)
            ) {
              const prevReleasedStatus =
                prev.latchedLocal.canvasId === canvasKey
                  ? nodeById.get(prev.latchedLocal.nodeId)?.type === 'question'
                    ? getTopicAgentAttentionStatus(
                        nodeById.get(prev.latchedLocal.nodeId)!.data,
                      )
                    : undefined
                  : prev.prevLiveStatusesByCanvas[prev.latchedLocal.canvasId]?.[
                      prev.latchedLocal.nodeId
                    ];
              if (prevReleasedStatus === 'idle') {
                nextSeq = Math.max(Date.now(), nextSeq + 1);
                nextViewedAtByCanvas = {
                  ...prev.viewedAtByCanvas,
                  [prev.latchedLocal.canvasId]: {
                    ...prev.viewedAtByCanvas[prev.latchedLocal.canvasId],
                    [prev.latchedLocal.nodeId]: nextSeq,
                  },
                };
              }
            }
            const priorViewed = nextViewedAtByCanvas[canvasKey]?.[node.id] ?? 0;
            return {
              ...prev,
              seq: nextSeq,
              prevCanvasId: canvasKey,
              prevActiveNodeId: node.id,
              viewedAtByCanvas: nextViewedAtByCanvas,
              latchedLocal: {
                canvasId: canvasKey,
                nodeId: node.id,
                status: preStatus,
                sortActivityAt: Math.max(
                  getNodeLastActivityAt(node.data),
                  priorViewed,
                ),
              },
            };
          });
        }
      }

      const studioActive = usePanelStore.getState().isStudio;
      if (!studioActive) {
        selectNodes([node.id], false);
        if (rfInstance && canvasWrapper) {
          revealNodesOnCanvas(rfInstance, canvasWrapper, [node.id]);
        }
      }

      if (node.type === 'spacePreview') {
        const targetCanvasId = getSpacePreviewTargetId(node);
        openSpaceShortcutTarget({
          targetCanvasId,
          entryNodeId: node.id,
          sourceCanvasId: canvasId,
          workspaceId,
        });
      } else if (node.type === 'question') {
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
      } else if (rfInstance || studioActive) {
        toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
      }

      const panel = usePanelStore.getState();
      if (isMobileViewport()) {
        panel.setLeftCollapsed(true);
      }
    },
    [
      canvasId,
      canvasKey,
      canvasWrapper,
      nodeById,
      rfInstance,
      selectNodes,
      t,
      workspaceId,
    ],
  );

  const activateRemoteAgent = useCallback(
    (item: RemoteActiveAgentItem) => {
      const key = `${item.canvasId}:${item.agent.threadId}`;
      const preAttention = remoteStatusToAttention(item.agent.status);
      setMruState((prev) => {
        let nextSeq = prev.seq;
        let nextRemoteViewedAt = prev.remoteViewedAtByKey;
        if (prev.latchedRemote && prev.latchedRemote.key !== key) {
          const prevStatus = prev.prevRemoteStatuses[prev.latchedRemote.key];
          if (prevStatus === 'idle') {
            nextSeq = Math.max(Date.now(), nextSeq + 1);
            nextRemoteViewedAt = {
              ...prev.remoteViewedAtByKey,
              [prev.latchedRemote.key]: nextSeq,
            };
          }
        }
        const nextInteracted = prev.interactedRemoteByCanvas[canvasKey]
          ? prev.interactedRemoteByCanvas
          : { ...prev.interactedRemoteByCanvas, [canvasKey]: true };
        return {
          ...prev,
          seq: nextSeq,
          prevActiveRemoteKey: key,
          remoteViewedAtByKey: nextRemoteViewedAt,
          interactedRemoteByCanvas: nextInteracted,
          latchedRemote:
            preAttention !== 'idle'
              ? {
                  key,
                  item,
                  status: preAttention,
                  sortActivityAt: Math.max(
                    item.agent.lastActivityAt ?? 0,
                    nextRemoteViewedAt[key] ?? 0,
                  ),
                }
              : prev.latchedRemote?.key === key
                ? prev.latchedRemote
                : null,
        };
      });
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
    },
    [canvasKey],
  );

  const renderNodeRow = useCallback(
    (nodeId: string, depth: number) => {
      const node = nodeById.get(nodeId);
      if (!node) {
        return null;
      }
      const isSelected = isStudio
        ? activePreviewNodeId === node.id
        : Boolean(node.selected || activePreviewNodeId === node.id);
      const canRename =
        node.type === 'spacePreview'
          ? canRenameSpacePreviewNode(node)
          : canWrite && !node.data.locked;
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
          draggable={Boolean(canvasId)}
          onDragStart={(event) => {
            if (!canvasId) {
              return;
            }
            writeChatNodesDragData(event.dataTransfer, {
              canvasId,
              nodeIds: [node.id],
            });
          }}
          editable={canRename}
          renameOnDoubleClick={false}
          onRename={(nextName) => handleRenameNode(node, nextName)}
          onClick={() => activateNode(node, false)}
          onDoubleClick={() => activateNode(node, true)}
          renderMenuItems={({ closeMenu, anchorElement, startRename }) => (
            <NodeActionMenuItems
              node={node}
              canvasId={canvasId}
              canWrite={canWrite}
              surface="sidebar"
              anchorElement={anchorElement}
              onRequestRename={canRename ? startRename : undefined}
              onSelectAction={closeMenu}
            />
          )}
        />
      );
    },
    [
      activateNode,
      activePreviewNodeId,
      canWrite,
      canvasId,
      getNodeLabel,
      handleRenameNode,
      isStudio,
      nodeById,
    ],
  );

  const hasInteractedRemoteInSpace = Boolean(
    effectiveMruState.interactedRemoteByCanvas[canvasKey],
  );

  const renderOtherSpacesSection = useCallback(() => {
    if (otherSpaceItems.length === 0) {
      return null;
    }
    const sectionId = 'other-spaces';
    const defaultCollapsed =
      otherSpacesAttentionStatus === 'idle' &&
      !hasInteractedRemoteInSpace &&
      activeRemoteKey === null;
    const sectionCollapsed = isSectionCollapsed(sectionId, defaultCollapsed);
    return (
      <div
        key={sectionId}
        className="mb-1"
        data-testid="topic-section-other-spaces"
      >
        <TreeRowItem
          depth={0}
          role="treeitem"
          aria-expanded={!sectionCollapsed}
          icon={
            <SectionHeaderIcon
              icon={<SpaceSectionIcon size={14} className="h-3.5! w-3.5!" />}
              attentionStatus={otherSpacesAttentionStatus}
            />
          }
          label={`${t('topics.otherSpaces')} (${otherSpaceItems.length})`}
          isCollapsible
          isCollapsed={sectionCollapsed}
          onToggleCollapse={() => toggleSection(sectionId, defaultCollapsed)}
          onClick={() => toggleSection(sectionId, defaultCollapsed)}
          renderMenuItems={({ closeMenu }) => (
            <>
              <div className={MENU_SECTION_LABEL_CLASS}>
                {t('topics.recentIdleLimitLabel')}
              </div>
              {OTHER_SPACES_IDLE_LIMITS.map((limit) => {
                const selected = otherSpacesIdleLimit === limit;
                return (
                  <DropdownMenuItem
                    key={limit}
                    role="menuitemradio"
                    aria-checked={selected}
                    data-testid={`topic-other-spaces-limit-${limit}`}
                    trailing={
                      <span className={MENU_CHECK_CLASS}>
                        {selected && <Check size={14} aria-hidden="true" />}
                      </span>
                    }
                    onClick={() => {
                      handleSelectOtherSpacesIdleLimit(limit);
                      closeMenu();
                    }}
                  >
                    {t('topics.recentIdleLimitOption', { count: limit })}
                  </DropdownMenuItem>
                );
              })}
            </>
          )}
        />
        {!sectionCollapsed &&
          otherSpaceItems.map((item) => {
            const key = `${item.canvasId}:${item.agent.threadId}`;
            const isSelected = activeRemoteKey === key;
            const spaceLabel =
              spaceTitles[item.canvasId]?.trim() ||
              item.spaceTitle?.trim() ||
              t('canvasList.untitled');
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
    handleSelectOtherSpacesIdleLimit,
    hasInteractedRemoteInSpace,
    isSectionCollapsed,
    otherSpaceItems,
    otherSpacesAttentionStatus,
    otherSpacesIdleLimit,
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
      cluster?: TopicCluster,
    ) => {
      if (nodeIds.length === 0) {
        return null;
      }
      const defaultCollapsed = Boolean(cluster?.isInstruction);
      const sectionCollapsed = isSectionCollapsed(sectionId, defaultCollapsed);
      const clusterActionNodeIds = cluster
        ? nodeById.has(cluster.anchorNodeId)
          ? Array.from(new Set([cluster.anchorNodeId, ...cluster.nodeIds]))
          : cluster.nodeIds
        : [];
      const showClusterMenu =
        Boolean(cluster) &&
        canWrite &&
        Boolean(canvasId) &&
        canvasId !== worldCanvasId &&
        clusterActionNodeIds.length > 0;
      return (
        <div
          key={sectionId}
          className="mb-1"
          data-testid={`topic-section-${sectionId}`}
        >
          <TreeRowItem
            depth={0}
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
            draggable={Boolean(cluster && canvasId && nodeIds.length > 0)}
            onDragStart={
              cluster && canvasId
                ? (event) => {
                    writeChatNodesDragData(event.dataTransfer, {
                      canvasId,
                      nodeIds,
                    });
                  }
                : undefined
            }
            onToggleCollapse={() => toggleSection(sectionId, defaultCollapsed)}
            onClick={() => toggleSection(sectionId, defaultCollapsed)}
            renderMenuItems={
              showClusterMenu
                ? ({ closeMenu, anchorElement }) => (
                    <TopicClusterActionMenuItems
                      nodeIds={clusterActionNodeIds}
                      canvasId={canvasId}
                      canWrite={canWrite}
                      anchorElement={anchorElement}
                      onSelectAction={closeMenu}
                    />
                  )
                : undefined
            }
          />
          {!sectionCollapsed &&
            nodeIds.map((nodeId) => renderNodeRow(nodeId, 1))}
        </div>
      );
    },
    [
      canWrite,
      canvasId,
      isSectionCollapsed,
      nodeById,
      renderNodeRow,
      toggleSection,
      worldCanvasId,
    ],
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
                    item.cluster,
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
                  cluster,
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
