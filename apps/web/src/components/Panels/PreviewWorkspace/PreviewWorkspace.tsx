// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The tabbed, optionally split preview surface.
 *
 * Renders at most two horizontally arranged groups (§9). The separator is
 * both pointer-draggable and keyboard-operable; the ratio is clamped by the
 * model so neither group can be dragged to uselessness.
 */

import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { createId } from '@huabu/shared';

import { Button } from '@/components/Common/Button';
import { Modal } from '@/components/Common/Modal';
import { TabPointerSensor } from '@/components/Common/TabPointerSensor';
import { createQuestionNodeAndCompose } from '@/components/Nodes/question/questionCompose';
import { requestCreateChildSpace } from '@/components/Space/createChildSpaceAction';
import { useConversationTitles } from '@/hooks/useConversationTitles';
import useCanvasStore, {
  selectCanWriteCanvas,
  endNodeEditing,
} from '@/store/canvasStore';
import { conversationViewForNode } from '@/store/conversationOwner';
import {
  dataPreviewDraftKey,
  isDataPreviewSessionDirty,
  useDataPreviewDraftStore,
} from '@/store/dataPreviewDraftStore';
import {
  openNewChat as createWorkspaceChat,
  openPreviewNode,
} from '@/store/previewWorkspace/actions';
import {
  closeTab as previewCloseTab,
  closeTabs as previewCloseTabs,
  resolveWorkspaceScopedCanvasId,
} from '@/store/previewWorkspace/model';
import {
  messageListViewKey,
  nodePreviewViewKey,
  previewTargetKey,
  reconcilePreviewScrollTargets,
} from '@/store/previewWorkspace/scrollMemory';
import {
  usePreviewWorkspaceStore,
  type PreviewWorkspaceState,
} from '@/store/previewWorkspace/store';
import {
  addSpaceNode,
  endSpaceNodeEditing,
  ensureSpaceLoaded,
  getSpaceSnapshot,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import {
  clearPointerChatDropHover,
  dropNodesOnChatAtPoint,
  extractDndPointerCoordinates,
  updatePointerChatDropHover,
} from '@/utils/io/chatNodeDrop';
import { pageLifecycle } from '@/utils/pageLifecycle';
import { useIsMobileViewport } from '@/utils/spaceRoute';

import { PreviewGroup } from './PreviewGroup';
import { PreviewTabDragOverlay } from './PreviewTab';
import { newChatElementId, tabElementId } from './PreviewTabStrip';
import {
  groupDropId,
  resolveTabDropDestination,
  resolveTabDropIndicator,
} from './tabDnd';

import type {
  CanvasPreviewWorkspace,
  ClosePreviewTabsScope,
  PreviewTarget,
} from '@/store/previewWorkspace/model';
import type { Node } from '@xyflow/react';

/** Keyboard nudge per Arrow press on the separator. */
const RATIO_STEP = 0.05;

const selectWorkspace = (s: PreviewWorkspaceState) => s.workspace;

export function PreviewTabDragOverlayPortal({
  tab,
}: {
  tab: CanvasPreviewWorkspace['tabs'][string] | undefined;
}) {
  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="contents" data-testid="preview-tab-drag-portal">
      <DragOverlay dropAnimation={null}>
        {tab ? <PreviewTabDragOverlay tab={tab} /> : null}
      </DragOverlay>
    </div>,
    document.body,
  );
}

export function settleActivePreviewTab(
  workspace: CanvasPreviewWorkspace,
  nodes: readonly Node[],
  tabId: string,
  settle: (nodeId: string) => void = endNodeEditing,
): void {
  if (!workspace.groups.some((group) => group.activeTabId === tabId)) return;

  const target = workspace.tabs[tabId]?.target;
  if (target?.kind !== 'node') return;
  const node = nodes.find((candidate) => candidate.id === target.nodeId);
  if (node?.type === 'note' || node?.type === 'frame' || node?.type === 'text')
    settle(node.id);
}

const tabCollisionDetection: CollisionDetection = (args) => {
  const tabContainers = args.droppableContainers.filter(
    (container) => container.data.current?.type === 'preview-tab',
  );

  if (args.pointerCoordinates) {
    const groupCollisions = pointerWithin({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        (container) => container.data.current?.type === 'preview-group',
      ),
    });
    const hoveredGroups = new Set(groupCollisions.map(({ id }) => id));
    // Overflowing tab rectangles can extend into another group's viewport.
    const tabCollisions = pointerWithin({
      ...args,
      droppableContainers: tabContainers.filter((container) => {
        const groupId = container.data.current?.groupId;
        return (
          typeof groupId === 'string' && hoveredGroups.has(groupDropId(groupId))
        );
      }),
    });
    return tabCollisions.length ? [tabCollisions[0]] : groupCollisions;
  }

  return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter(
      (container) =>
        container.data.current?.type === 'preview-tab' ||
        (container.data.current?.type === 'preview-group' &&
          container.data.current.isEmpty),
    ),
  });
};

export function PreviewWorkspace({
  onCollapse,
  isFullscreen = false,
  isStudio = false,
  onToggleFullscreen,
  onSwitchToCanvas,
  onOpenTopics,
}: {
  /** Collapses the surface, when the host offers that. */
  onCollapse?: () => void;
  isFullscreen?: boolean;
  isStudio?: boolean;
  onToggleFullscreen?: () => void;
  onSwitchToCanvas?: () => void;
  onOpenTopics?: () => void;
} = {}) {
  const { t } = useTranslation();
  const isMobileViewport = useIsMobileViewport();
  const workspace = usePreviewWorkspaceStore(selectWorkspace);
  useEffect(
    () =>
      pageLifecycle.register('preview-editors', {
        settle: () => {
          const current = usePreviewWorkspaceStore.getState().workspace;
          for (const group of current.groups) {
            if (!group.activeTabId) continue;
            const target = current.tabs[group.activeTabId]?.target;
            if (target?.kind !== 'node') continue;
            const snapshot = getSpaceSnapshot(target.canvasId);
            settleActivePreviewTab(
              current,
              snapshot.nodes,
              group.activeTabId,
              (nodeId) => endSpaceNodeEditing(target.canvasId, nodeId),
            );
          }
        },
      }),
    [],
  );
  useConversationTitles(workspace);
  const canvasId = usePreviewWorkspaceStore((s) => s.canvasId);
  const workspaceMode = usePreviewWorkspaceStore((s) => s.mode);
  const studioWorkspaceId = usePreviewWorkspaceStore(
    (s) => s.studioWorkspaceId,
  );
  const canWrite = useCanvasStore(selectCanWriteCanvas);
  const nodeFocusRequest = usePreviewWorkspaceStore((s) => s.nodeFocusRequest);
  const chatOpenRequest = usePreviewWorkspaceStore((s) => s.chatOpenRequest);
  const consumeNodeFocusRequest = usePreviewWorkspaceStore(
    (s) => s.consumeNodeFocusRequest,
  );
  const consumeChatOpenRequest = usePreviewWorkspaceStore(
    (s) => s.consumeChatOpenRequest,
  );
  const activateTab = usePreviewWorkspaceStore((s) => s.activateTab);
  const closeTab = usePreviewWorkspaceStore((s) => s.closeTab);
  const closeTabs = usePreviewWorkspaceStore((s) => s.closeTabs);
  const promoteTab = usePreviewWorkspaceStore((s) => s.promoteTab);
  const moveTab = usePreviewWorkspaceStore((s) => s.moveTab);
  const setActiveGroup = usePreviewWorkspaceStore((s) => s.setActiveGroup);
  const setSplitRatio = usePreviewWorkspaceStore((s) => s.setSplitRatio);
  const splitGroup = usePreviewWorkspaceStore((s) => s.splitGroup);
  const closeEmptyGroup = usePreviewWorkspaceStore((s) => s.closeEmptyGroup);
  const closingFocusRef = useRef<Element | null>(null);

  useLayoutEffect(() => {
    const previousFocus = closingFocusRef.current;
    closingFocusRef.current = null;
    if (
      !previousFocus ||
      previousFocus.isConnected ||
      document.activeElement !== document.body
    ) {
      return;
    }
    const group = workspace.groups.find(
      (candidate) => candidate.id === workspace.activeGroupId,
    );
    if (!group) return;
    document
      .getElementById(
        group.activeTabId
          ? tabElementId(group.id, group.activeTabId)
          : newChatElementId(group.id),
      )
      ?.focus({ preventScroll: true });
  }, [workspace]);

  const scrollTargets = useMemo(
    () => Object.values(workspace.tabs).map(({ target }) => target),
    [workspace.tabs],
  );
  const pooledDocuments = useSpaceDocumentStore((s) => s.documents);
  const scrollViewKeys = useCanvasStore(
    useShallow((state) =>
      scrollTargets.map((target) => {
        if (target.kind === 'chat' || target.kind === 'conversation') {
          return messageListViewKey(target.canvasId, target.threadId);
        }
        if (target.kind === 'file') return previewTargetKey(target);
        // Cross-origin frame scroll state is neither accessible nor retained.
        if (target.kind === 'url') return undefined;

        const spaceNodes =
          target.canvasId === state.canvasId
            ? state.nodes
            : (pooledDocuments[target.canvasId]?.nodes ?? []);
        const node = spaceNodes.find(
          (candidate) => candidate.id === target.nodeId,
        );
        if (!node) return undefined;
        const view = conversationViewForNode(node, target.canvasId);
        return view
          ? messageListViewKey(
              view.conversationOwner.canvasId,
              view.conversationOwner.threadId,
            )
          : nodePreviewViewKey(target.canvasId, target.nodeId);
      }),
    ),
  );
  const scrollRegistrations = useMemo(() => {
    const registrations: Array<{
      target: PreviewTarget;
      viewKey: string;
    }> = [];
    for (const [index, target] of scrollTargets.entries()) {
      const viewKey = scrollViewKeys[index];
      if (viewKey) registrations.push({ target, viewKey });
    }
    return registrations;
  }, [scrollTargets, scrollViewKeys]);

  const scrollScopeKey =
    workspaceMode === 'studio'
      ? `studio:${studioWorkspaceId || 'default'}`
      : canvasId;

  useEffect(() => {
    reconcilePreviewScrollTargets(scrollScopeKey, scrollRegistrations);
  }, [scrollScopeKey, scrollRegistrations]);

  const activateWorkspaceTab = activateTab;

  const collapseAfterClose = () => {
    if (!onCollapse) return;
    // Portal menus live outside the panel; hand focus back before its host hides it.
    if (closingFocusRef.current?.closest('[role="menu"]')) {
      containerRef.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true });
    }
    closingFocusRef.current = null;
    onCollapse();
  };

  const [pendingDirtyClose, setPendingDirtyClose] = useState<
    | { kind: 'single'; tabId: string; dirtyKeys: string[] }
    | {
        kind: 'batch';
        tabId: string;
        scope: ClosePreviewTabsScope;
        dirtyKeys: string[];
      }
    | null
  >(null);

  const collectRemovedDirtyDrafts = (
    current: CanvasPreviewWorkspace,
    next: CanvasPreviewWorkspace,
  ): { firstTabId: string | null; dirtyKeys: string[] } => {
    const sessions = useDataPreviewDraftStore.getState().sessions;
    let firstTabId: string | null = null;
    const dirtyKeys: string[] = [];
    for (const tabId of Object.keys(current.tabs)) {
      if (next.tabs[tabId]) continue;
      const target = current.tabs[tabId]?.target;
      if (target?.kind !== 'node') continue;
      const key = dataPreviewDraftKey(target.canvasId, target.nodeId);
      if (key && isDataPreviewSessionDirty(sessions[key])) {
        if (!firstTabId) firstTabId = tabId;
        dirtyKeys.push(key);
      }
    }
    return { firstTabId, dirtyKeys };
  };

  const executeCloseWorkspaceTab = (tabId: string) => {
    closingFocusRef.current = document.activeElement;
    const before = usePreviewWorkspaceStore.getState().workspace;
    closeTab(tabId);
    const after = usePreviewWorkspaceStore.getState().workspace;
    if (
      Object.keys(before.tabs).length > 0 &&
      Object.keys(after.tabs).length === 0
    ) {
      collapseAfterClose();
    }
  };

  const executeCloseWorkspaceTabs = (
    tabId: string,
    scope: ClosePreviewTabsScope,
  ) => {
    closingFocusRef.current = document.activeElement;
    const before = usePreviewWorkspaceStore.getState().workspace;
    closeTabs(tabId, scope);
    const after = usePreviewWorkspaceStore.getState().workspace;
    if (
      Object.keys(before.tabs).length > 0 &&
      Object.keys(after.tabs).length === 0
    ) {
      collapseAfterClose();
    }
  };

  const closeWorkspaceTab = (tabId: string) => {
    const before = usePreviewWorkspaceStore.getState().workspace;
    const simulated = previewCloseTab(before, tabId);
    const { firstTabId, dirtyKeys } = collectRemovedDirtyDrafts(
      before,
      simulated,
    );
    if (dirtyKeys.length > 0) {
      if (firstTabId) activateTab(firstTabId);
      setPendingDirtyClose({ kind: 'single', tabId, dirtyKeys });
      return;
    }
    executeCloseWorkspaceTab(tabId);
  };

  const closeWorkspaceTabs = (tabId: string, scope: ClosePreviewTabsScope) => {
    const before = usePreviewWorkspaceStore.getState().workspace;
    const simulated = previewCloseTabs(before, tabId, scope);
    const { firstTabId, dirtyKeys } = collectRemovedDirtyDrafts(
      before,
      simulated,
    );
    if (dirtyKeys.length > 0) {
      if (firstTabId) activateTab(firstTabId);
      setPendingDirtyClose({ kind: 'batch', tabId, scope, dirtyKeys });
      return;
    }
    executeCloseWorkspaceTabs(tabId, scope);
  };

  const confirmPendingDirtyClose = () => {
    if (!pendingDirtyClose) return;
    const current = pendingDirtyClose;
    setPendingDirtyClose(null);
    useDataPreviewDraftStore.getState().clearSessions(current.dirtyKeys);
    if (current.kind === 'single') {
      executeCloseWorkspaceTab(current.tabId);
    } else {
      executeCloseWorkspaceTabs(current.tabId, current.scope);
    }
  };
  const closeWorkspaceEmptyGroup = (groupId: string) => {
    closingFocusRef.current = document.activeElement;
    closeEmptyGroup(groupId);
  };
  const resolveCreationCanvasId = useCallback(
    (groupId?: string): string => {
      if (!isStudio) return canvasId;
      const current = usePreviewWorkspaceStore.getState().workspace;
      const group =
        (groupId ? current.groups.find((g) => g.id === groupId) : undefined) ??
        current.groups.find((g) => g.id === current.activeGroupId) ??
        current.groups[0];
      const activeTargetCanvasId = group?.activeTabId
        ? current.tabs[group.activeTabId]?.target.canvasId
        : undefined;
      if (activeTargetCanvasId) return activeTargetCanvasId;
      if (canvasId) return canvasId;
      const activeStoreCanvasId = resolveWorkspaceScopedCanvasId(
        useCanvasStore.getState(),
        useWorkspaceStore.getState().workspaceId,
      );
      if (activeStoreCanvasId) return activeStoreCanvasId;
      return Object.keys(useWorkspaceStore.getState().spaceTitles)[0] ?? '';
    },
    [canvasId, isStudio],
  );
  const openNewChat = useCallback(
    (groupId: string) => {
      const targetCanvasId = resolveCreationCanvasId(groupId);
      if (!targetCanvasId) return;
      void createWorkspaceChat(groupId, targetCanvasId);
    },
    [resolveCreationCanvasId],
  );
  const canOfferCreation = (groupId: string) => {
    const targetCanvasId = resolveCreationCanvasId(groupId);
    if (!targetCanvasId) return false;
    const snapshot = getSpaceSnapshot(targetCanvasId);
    return !snapshot.notFound && (snapshot.isLoading || snapshot.canWrite);
  };
  const captureCreationGuard = useCallback(
    (groupId: string, targetCanvasId: string) => {
      const workspaceIdAtStart = useWorkspaceStore.getState().workspaceId;
      const layoutAtStart = usePreviewWorkspaceStore.getState();
      return () => {
        const current = usePreviewWorkspaceStore.getState();
        return (
          useWorkspaceStore.getState().workspaceId === workspaceIdAtStart &&
          current.mode === layoutAtStart.mode &&
          current.canvasId === layoutAtStart.canvasId &&
          current.studioWorkspaceId === layoutAtStart.studioWorkspaceId &&
          current.workspace.groups.some((group) => group.id === groupId) &&
          getSpaceSnapshot(targetCanvasId).canWrite
        );
      };
    },
    [],
  );
  const openNewAgent = (groupId: string) => {
    const targetCanvasId = resolveCreationCanvasId(groupId);
    if (!targetCanvasId) return;
    const isCurrent = captureCreationGuard(groupId, targetCanvasId);
    void (async () => {
      await ensureSpaceLoaded(targetCanvasId);
      if (!isCurrent()) return;
      await createQuestionNodeAndCompose({
        addNode: (input) => {
          addSpaceNode(targetCanvasId, { ...input, selectOnCreate: !isStudio });
        },
        canvasId: targetCanvasId,
        previewOptions: { groupId, transient: false },
        isCurrent,
      });
    })();
  };
  const openNewNote = (groupId: string) => {
    const targetCanvasId = resolveCreationCanvasId(groupId);
    if (!targetCanvasId) return;
    const isCurrent = captureCreationGuard(groupId, targetCanvasId);
    const createInSpace = () => {
      if (!isCurrent()) return;
      const noteId = createId('node');
      addSpaceNode(targetCanvasId, {
        id: noteId,
        nodeType: 'note',
        data: { content: '', origin: { type: 'user-created' } },
        selectOnCreate: !isStudio,
      });
      if (
        getSpaceSnapshot(targetCanvasId).nodes.some(
          (node) => node.id === noteId,
        )
      ) {
        openPreviewNode(noteId, {
          canvasId: targetCanvasId,
          groupId,
          transient: false,
          userInitiated: true,
        });
      }
    };
    if (
      useCanvasStore.getState().canvasId === targetCanvasId ||
      !getSpaceSnapshot(targetCanvasId).isLoading
    ) {
      createInSpace();
      return;
    }
    void ensureSpaceLoaded(targetCanvasId).then(createInSpace);
  };
  const openNewChildSpace = useCallback(
    (groupId: string) => {
      const targetCanvasId = resolveCreationCanvasId(groupId);
      if (!targetCanvasId) return;
      const isCurrent = captureCreationGuard(groupId, targetCanvasId);
      const createInSpace = () => {
        if (!isCurrent()) return;
        requestCreateChildSpace(undefined, [], {
          autoPlace: true,
          canvasId: targetCanvasId,
        });
      };
      if (
        useCanvasStore.getState().canvasId === targetCanvasId ||
        !getSpaceSnapshot(targetCanvasId).isLoading
      ) {
        createInSpace();
        return;
      }
      void ensureSpaceLoaded(targetCanvasId).then(createInSpace);
    },
    [resolveCreationCanvasId, captureCreationGuard],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const separatorDragCleanupRef = useRef<(() => void) | null>(null);
  const [isResizing, setIsResizing] = useState(false);
  const [activeDragTabId, setActiveDragTabId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const singleMobilePane = isMobileViewport;
  const renderedGroups = useMemo(() => {
    if (!singleMobilePane || workspace.groups.length <= 1) {
      return workspace.groups;
    }
    const primary =
      workspace.groups.find(
        (candidate) => candidate.id === workspace.activeGroupId,
      ) ?? workspace.groups[0];
    const allTabIds = workspace.groups.flatMap((candidate) => candidate.tabIds);
    const activeTabId =
      primary.activeTabId ??
      workspace.groups.find((candidate) => candidate.activeTabId !== null)
        ?.activeTabId ??
      null;
    return [
      {
        ...primary,
        tabIds: allTabIds,
        activeTabId,
      },
    ];
  }, [singleMobilePane, workspace.activeGroupId, workspace.groups]);
  const isSplit = renderedGroups.length > 1;
  const sensors = useSensors(
    useSensor(TabPointerSensor, {
      activationConstraint: { distance: 5 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const clearTabDrag = useCallback(() => {
    clearPointerChatDropHover();
    setActiveDragTabId(null);
    setDragOverId(null);
  }, []);

  const onTabDragStart = useCallback(({ active }: DragStartEvent) => {
    setActiveDragTabId(String(active.id));
  }, []);

  const onTabDragMove = useCallback((event: DragMoveEvent) => {
    const tab =
      usePreviewWorkspaceStore.getState().workspace.tabs[
        String(event.active.id)
      ];
    if (tab?.target.kind !== 'node') {
      clearPointerChatDropHover();
      return;
    }
    if (
      updatePointerChatDropHover(
        extractDndPointerCoordinates(event),
        tab.target.canvasId,
      )
    ) {
      setDragOverId(null);
    }
  }, []);

  const onTabDragOver = useCallback(({ over }: DragOverEvent) => {
    setDragOverId(over ? String(over.id) : null);
  }, []);

  const onTabDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      const tabId = String(active.id);
      const tab = usePreviewWorkspaceStore.getState().workspace.tabs[tabId];
      clearTabDrag();
      if (
        tab?.target.kind === 'node' &&
        dropNodesOnChatAtPoint(
          extractDndPointerCoordinates(event),
          tab.target.canvasId,
          [tab.target.nodeId],
        )
      ) {
        return;
      }
      if (!over) return;
      const destination = resolveTabDropDestination(
        usePreviewWorkspaceStore.getState().workspace,
        tabId,
        String(over.id),
      );
      if (!destination) return;
      moveTab(tabId, destination);
      activateTab(tabId);
    },
    [activateTab, clearTabDrag, moveTab],
  );

  const activeDragTab = activeDragTabId
    ? workspace.tabs[activeDragTabId]
    : undefined;
  const tabDropIndicator = resolveTabDropIndicator(
    workspace,
    activeDragTabId,
    dragOverId,
  );

  const onSeparatorPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      separatorDragCleanupRef.current?.();
      const target = e.currentTarget;
      const pointerId = e.pointerId;
      target.setPointerCapture(pointerId);
      setIsResizing(true);

      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const bounds = containerRef.current?.getBoundingClientRect();
        if (!bounds || bounds.width === 0) return;
        setSplitRatio((ev.clientX - bounds.left) / bounds.width);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        window.removeEventListener('blur', cleanup);
        target.removeEventListener('lostpointercapture', finish);
        if (target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
        if (separatorDragCleanupRef.current === cleanup) {
          separatorDragCleanupRef.current = null;
        }
        setIsResizing(false);
      };
      const finish = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
      };

      separatorDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      window.addEventListener('blur', cleanup);
      target.addEventListener('lostpointercapture', finish);
    },
    [setSplitRatio],
  );

  useEffect(
    () => () => {
      separatorDragCleanupRef.current?.();
    },
    [isSplit],
  );

  const onSeparatorKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const delta = e.key === 'ArrowLeft' ? -RATIO_STEP : RATIO_STEP;
    // Read through the store rather than the render-time value: a held or
    // rapidly repeated key fires several times before React re-renders, and
    // a closed-over ratio would make every one of them a no-op after the
    // first.
    const current = usePreviewWorkspaceStore.getState().workspace.splitRatio;
    setSplitRatio(current + delta);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={tabCollisionDetection}
      onDragStart={onTabDragStart}
      onDragMove={onTabDragMove}
      onDragOver={onTabDragOver}
      onDragEnd={onTabDragEnd}
      onDragCancel={clearTabDrag}
    >
      <div ref={containerRef} className="flex h-full w-full overflow-hidden">
        {renderedGroups.map((group, index) => (
          <Fragment key={group.id}>
            {index > 0 && (
              /*
               * Keyboard-movable pane divider (§9). `jsx-a11y` treats
               * `separator` as non-interactive even when focusable, so the key
               * handler needs an exemption; the matching `tabIndex` allowance
               * is configured repo-wide in `eslint.config.mjs`.
               */
              /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */
              <div
                role="separator"
                aria-orientation="vertical"
                data-resizing={isResizing ? true : undefined}
                aria-label={t('preview.resizeGroups')}
                aria-valuenow={Math.round(workspace.splitRatio * 100)}
                aria-valuemin={20}
                aria-valuemax={80}
                tabIndex={0}
                onPointerDown={onSeparatorPointerDown}
                onKeyDown={onSeparatorKeyDown}
                className="group focus-visible:outline-info z-10 -mx-1 flex w-2 shrink-0 cursor-col-resize touch-none items-center justify-center focus-visible:outline-1"
              >
                <div className="bg-edge-default group-hover:bg-info/30 group-data-[resizing=true]:bg-info/50 h-full w-px group-hover:w-1 group-data-[resizing=true]:w-1" />
              </div>
            )}
            <div
              className="flex h-full min-w-0 flex-col"
              style={{
                width: isSplit
                  ? `${(index === 0 ? workspace.splitRatio : 1 - workspace.splitRatio) * 100}%`
                  : '100%',
              }}
            >
              <PreviewGroup
                group={group}
                workspace={workspace}
                adjacentNodeTarget={
                  isSplit
                    ? (() => {
                        const otherGroup = renderedGroups[1 - index];
                        const otherTarget = otherGroup?.activeTabId
                          ? workspace.tabs[otherGroup.activeTabId]?.target
                          : undefined;
                        return otherTarget?.kind === 'node'
                          ? otherTarget
                          : undefined;
                      })()
                    : undefined
                }
                isFocused={
                  singleMobilePane || group.id === workspace.activeGroupId
                }
                onFocus={() => setActiveGroup(group.id)}
                onActivate={activateWorkspaceTab}
                onClose={closeWorkspaceTab}
                onCloseTabs={closeWorkspaceTabs}
                onPromote={promoteTab}
                nodeFocusRequest={nodeFocusRequest}
                onNodeFocusRequestHandled={consumeNodeFocusRequest}
                chatOpenRequest={chatOpenRequest}
                onChatOpenRequestHandled={consumeChatOpenRequest}
                onSplit={singleMobilePane ? undefined : splitGroup}
                onCloseEmptyGroup={
                  singleMobilePane
                    ? undefined
                    : () => closeWorkspaceEmptyGroup(group.id)
                }
                onNewChat={() => openNewChat(group.id)}
                onNewAgent={
                  (isStudio ? canOfferCreation(group.id) : canWrite)
                    ? () => openNewAgent(group.id)
                    : undefined
                }
                onNewNote={
                  (isStudio ? canOfferCreation(group.id) : canWrite)
                    ? () => openNewNote(group.id)
                    : undefined
                }
                onNewChildSpace={
                  isStudio && canOfferCreation(group.id)
                    ? () => openNewChildSpace(group.id)
                    : undefined
                }
                onOpenTopics={onOpenTopics}
                tabDropIndicator={tabDropIndicator}
                isFullscreen={isFullscreen}
                isStudio={isStudio}
                onToggleFullscreen={
                  index === renderedGroups.length - 1
                    ? onToggleFullscreen
                    : undefined
                }
                onSwitchToCanvas={
                  index === renderedGroups.length - 1 && !singleMobilePane
                    ? onSwitchToCanvas
                    : undefined
                }
                onCollapse={
                  index === renderedGroups.length - 1 ? onCollapse : undefined
                }
              />
            </div>
          </Fragment>
        ))}
      </div>
      <PreviewTabDragOverlayPortal tab={activeDragTab} />
      <Modal
        isOpen={pendingDirtyClose !== null}
        title={t('dataNode.discardModalTitle')}
        description={t('dataNode.discardModalBody')}
        onClose={() => setPendingDirtyClose(null)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPendingDirtyClose(null)}
              data-testid="preview-workspace-keep-editing"
            >
              {t('dataNode.keepEditing')}
            </Button>
            <Button
              variant="solid"
              tone="danger"
              size="sm"
              onClick={confirmPendingDirtyClose}
              data-testid="preview-workspace-discard-changes"
            >
              {t('dataNode.discardChanges')}
            </Button>
          </div>
        }
      />
    </DndContext>
  );
}
