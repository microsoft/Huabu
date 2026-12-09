// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Preview Workspace store.
 *
 * The zustand binding for the pure model in `./model.ts`, plus the lifecycle
 * that moves a workspace between `./persistence.ts` and memory. Every action
 * here is a thin delegation to a reducer: the topology rules live in the
 * model so they stay testable without React, and this layer only owns which
 * Canvas is loaded and when the record is flushed.
 *
 * Per `docs/proposals/unified-preview-workspace.md` §12, layout is written on
 * Canvas change and page unload rather than on every mutation, so switching
 * tabs never touches storage.
 */

import { create } from 'zustand';

import {
  dataPreviewDraftKey,
  useDataPreviewDraftStore,
} from '../dataPreviewDraftStore';
import { usePanelStore } from '../panelStore';
import { usePreviewSearchStore } from '../previewSearchStore';
import { findObservedConversation } from '../remoteConversationOwner';
import {
  activateTab,
  closeMovedNodeTabs,
  closeTab,
  closeTabs,
  closeEmptyGroup,
  createEmptyWorkspace,
  findTabByTarget,
  groupOfTab,
  mergeGroups,
  moveTab,
  openTarget,
  promoteTab,
  replaceTabTarget,
  setActiveGroup,
  setSplitRatio,
  splitGroup,
  validateWorkspace,
  type CanvasPreviewWorkspace,
  type ClosePreviewTabsScope,
  type OpenPreviewTargetOptions,
  type PreviewTab,
  type PreviewTarget,
} from './model';
import {
  readStudioWorkspace,
  readWorkspace,
  seedWorkspaceFromLegacyChat,
  readWorkspaceCollapsed,
  writeStudioWorkspace,
  writeWorkspace,
} from './persistence';
import { previewTargetKey } from './scrollMemory';

/** Pre-workspace Chat state used to seed a Canvas opened for the first time. */
export type LegacyChatSeed = {
  chatThreadId?: string;
  questionNodeId?: string;
};

export type BeforePreviewTabRemoved = (tabId: string) => void;

const pendingMovedNodesByCanvas = new Map<string, Map<string, number>>();

function trackPendingMovedNodes(
  canvasId: string,
  nodeIds: Iterable<string>,
): () => void {
  const ids = Array.from(new Set(nodeIds)).filter(Boolean);
  if (!canvasId || ids.length === 0) return () => {};
  let counts = pendingMovedNodesByCanvas.get(canvasId);
  if (!counts) {
    counts = new Map();
    pendingMovedNodesByCanvas.set(canvasId, counts);
  }
  for (const id of ids) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = pendingMovedNodesByCanvas.get(canvasId);
    if (!current) return;
    for (const id of ids) {
      const next = (current.get(id) ?? 0) - 1;
      if (next > 0) current.set(id, next);
      else current.delete(id);
    }
    if (current.size === 0) pendingMovedNodesByCanvas.delete(canvasId);
  };
}

function isNodeMovePending(canvasId: string, nodeId: string): boolean {
  return (pendingMovedNodesByCanvas.get(canvasId)?.get(nodeId) ?? 0) > 0;
}

function collapseIfWorkspaceEmptied(
  previousWorkspace: CanvasPreviewWorkspace,
  nextWorkspace: CanvasPreviewWorkspace,
  state: Pick<
    PreviewWorkspaceState,
    'mode' | 'canvasId' | 'studioWorkspaceId'
  >,
  flush: () => void,
): void {
  if (
    Object.keys(previousWorkspace.tabs).length === 0 ||
    Object.keys(nextWorkspace.tabs).length > 0
  ) {
    return;
  }
  const panel = usePanelStore.getState();
  if (state.mode === 'studio' || panel.isStudio) {
    if (
      state.mode === 'studio'
        ? readStudioWorkspace(state.studioWorkspaceId || 'default') !== null
        : state.canvasId && readWorkspace(state.canvasId) !== null
    ) {
      flush();
    }
    return;
  }
  const wasCollapsed = panel.isRightCollapsed;
  panel.setRightCollapsed(true);
  if (wasCollapsed && state.canvasId && readWorkspace(state.canvasId) !== null) {
    flush();
  }
}

function commitWorkspace(
  state: PreviewWorkspaceState,
  workspace: CanvasPreviewWorkspace,
  beforeTabRemoved?: BeforePreviewTabRemoved,
): Partial<PreviewWorkspaceState> {
  const removedTabIds = Object.keys(state.workspace.tabs).filter(
    (tabId) => !workspace.tabs[tabId],
  );
  const removedDraftKeys: string[] = [];
  for (const tabId of removedTabIds) {
    beforeTabRemoved?.(tabId);
    const target = state.workspace.tabs[tabId]?.target;
    if (target?.kind === 'node') {
      const key = dataPreviewDraftKey(target.canvasId, target.nodeId);
      if (key) removedDraftKeys.push(key);
    }
  }
  if (removedDraftKeys.length > 0) {
    useDataPreviewDraftStore.getState().clearSessions(removedDraftKeys);
  }

  return {
    workspace,
    readIntentByTab: Object.fromEntries(
      Object.entries(state.readIntentByTab).filter(
        ([tabId, key]) =>
          workspace.tabs[tabId] &&
          previewTargetKey(workspace.tabs[tabId].target) === key,
      ),
    ),
    ...(state.nodeFocusRequest && !workspace.tabs[state.nodeFocusRequest.tabId]
      ? { nodeFocusRequest: null }
      : {}),
    ...(state.chatOpenRequest && !workspace.tabs[state.chatOpenRequest.tabId]
      ? { chatOpenRequest: null }
      : {}),
  };
}

export type PreviewWorkspaceState = {
  /** Storage scope currently mounted (`canvas` per-Space vs `studio` Workspace-wide). */
  mode: 'canvas' | 'studio';
  /** Active Workspace identifier while `mode === 'studio'`. */
  studioWorkspaceId: string;
  /** Canvas whose layout is currently in memory (or route Space hint in Studio); `''` before the first load. */
  canvasId: string;
  workspace: CanvasPreviewWorkspace;
  /** Explicit interaction in this Canvas visit; never persisted with the layout. */
  readIntentByTab: Record<string, string>;
  markTabInteracted: (tabId: string) => void;
  /** One-shot request to focus the editable surface of a specific tab. */
  nodeFocusRequest: { tabId: string; nonce: number } | null;
  /** Runtime-only sequence that keeps focus request identities monotonic. */
  nodeFocusRequestSeq: number;
  /** One-shot request controlling a Chat tab's initial scroll position. */
  chatOpenRequest: {
    tabId: string;
    position: 'last-user' | 'bottom';
    /**
     * A turn of the conversation to open on instead, by its history id.
     * `position` is where the list goes when the turn cannot be found.
     */
    turn?: string;
    nonce: number;
  } | null;
  /** Runtime-only sequence that keeps Chat open requests monotonic. */
  chatOpenRequestSeq: number;

  /**
   * Loads a Canvas's layout, flushing the outgoing Canvas first. Falls back
   * to the legacy Chat seed, then to an empty workspace, so a Canvas that
   * predates the workspace does not present an empty right side.
   */
  loadForCanvas: (canvasId: string, legacy?: LegacyChatSeed) => void;
  /**
   * Loads the Workspace-wide Studio workbench layout, flushing any outgoing
   * per-Canvas or Studio layout first.
   */
  loadForStudio: (workspaceId: string, routeCanvasId?: string) => void;
  /** Writes the in-memory layout for the active scope. */
  flush: () => void;

  openPreviewTarget: (
    target: PreviewTarget,
    options?: OpenPreviewTargetOptions & {
      /** Passive navigation must not count as explicit reading. */
      markReadIntent?: boolean;
    },
    beforeTabRemoved?: BeforePreviewTabRemoved,
  ) => string;
  closeTab: (tabId: string, beforeTabRemoved?: BeforePreviewTabRemoved) => void;
  closeTabs: (
    tabId: string,
    scope: ClosePreviewTabsScope,
    beforeTabRemoved?: BeforePreviewTabRemoved,
  ) => void;
  activateTab: (tabId: string) => void;
  promoteTab: (tabId: string) => void;
  moveTab: (
    tabId: string,
    destination: { groupId: string; index?: number },
    beforeTabRemoved?: BeforePreviewTabRemoved,
  ) => void;
  replaceTabTarget: (tabId: string, target: PreviewTarget) => void;
  mergeGroups: (beforeTabRemoved?: BeforePreviewTabRemoved) => void;
  splitGroup: () => void;
  closeEmptyGroup: (groupId: string) => void;
  setActiveGroup: (groupId: string) => void;
  setSplitRatio: (ratio: number) => void;
  requestNodeFocus: (tabId: string) => void;
  consumeNodeFocusRequest: (tabId: string, nonce: number) => void;
  requestChatOpen: (
    tabId: string,
    position: 'last-user' | 'bottom',
    turn?: string,
  ) => void;
  consumeChatOpenRequest: (tabId: string, nonce: number) => void;
  /** Drops tabs whose node no longer exists and repairs dangling ids. */
  validate: (
    liveNodeIds: ReadonlySet<string>,
    targetCanvasId?: string,
  ) => void;
  /**
   * Marks source-Space nodes as part of an in-flight cross-Space move so an
   * early `DELETE_NODES` SSE event closes Question tabs instead of converting
   * them into stale read-only `conversation` targets.
   */
  markPendingNodeMove: (
    canvasId: string,
    nodeIds: Iterable<string>,
  ) => () => void;
  /**
   * Closes source-Space node and conversation tabs belonging to nodes moved to
   * another Space, updating either the active in-memory workspace or the
   * persisted record when the user switched Spaces while the move finished.
   */
  closeMovedSourceNodes: (
    canvasId: string,
    movedNodeIds: Iterable<string>,
    beforeTabRemoved?: BeforePreviewTabRemoved,
  ) => void;
};

export const usePreviewWorkspaceStore = create<PreviewWorkspaceState>(
  (set, get) => ({
    mode: 'canvas',
    studioWorkspaceId: '',
    canvasId: '',
    workspace: createEmptyWorkspace(),
    readIntentByTab: {},
    markTabInteracted: (tabId) => {
      const state = get();
      const tab = state.workspace.tabs[tabId];
      if (!tab) return;
      const key = previewTargetKey(tab.target);
      if (state.readIntentByTab[tabId] === key) return;
      set({ readIntentByTab: { ...state.readIntentByTab, [tabId]: key } });
    },
    nodeFocusRequest: null,
    nodeFocusRequestSeq: 0,
    chatOpenRequest: null,
    chatOpenRequestSeq: 0,

    loadForCanvas: (canvasId, legacy) => {
      const current = get();
      const panel = usePanelStore.getState();
      // While Studio is mounted, loading a Space only hydrates the sidebar's
      // route Space context and must not replace Studio's Workspace-level tabs.
      if (current.mode === 'studio' && panel.isStudio) {
        if (current.canvasId !== canvasId) {
          set({ canvasId });
        }
        return;
      }
      if (current.mode === 'canvas' && current.canvasId === canvasId) return;
      if (current.mode === 'studio' || current.canvasId) current.flush();

      const workspace =
        readWorkspace(canvasId) ??
        (legacy ? seedWorkspaceFromLegacyChat(canvasId, legacy) : null) ??
        createEmptyWorkspace();

      set({
        mode: 'canvas',
        studioWorkspaceId: '',
        canvasId,
        workspace,
        readIntentByTab: {},
        nodeFocusRequest: null,
        chatOpenRequest: null,
      });
      usePreviewSearchStore.getState().setPreferredSurface('canvas');
      // Open or closed belongs to the Canvas, like its tabs. One that never
      // recorded a choice starts closed when it has nothing to show (every
      // new Canvas) and otherwise keeps the panel as the user has it.
      if (!panel.isStudio) {
        panel.setRightCollapsed(
          readWorkspaceCollapsed(canvasId) ??
            (Object.keys(workspace.tabs).length === 0 ||
              panel.isRightCollapsed),
        );
      }
    },

    loadForStudio: (workspaceId, routeCanvasId) => {
      const normalizedWorkspaceId = workspaceId || 'default';
      const current = get();
      if (
        current.mode === 'studio' &&
        current.studioWorkspaceId === normalizedWorkspaceId
      ) {
        if (
          routeCanvasId !== undefined &&
          current.canvasId !== routeCanvasId
        ) {
          set({ canvasId: routeCanvasId });
        }
        return;
      }
      if (current.mode === 'studio' || current.canvasId) {
        current.flush();
      }

      const workspace =
        readStudioWorkspace(normalizedWorkspaceId) ??
        (routeCanvasId ? readWorkspace(routeCanvasId) : null) ??
        createEmptyWorkspace();

      set({
        mode: 'studio',
        studioWorkspaceId: normalizedWorkspaceId,
        canvasId: routeCanvasId ?? current.canvasId,
        workspace,
        readIntentByTab: {},
        nodeFocusRequest: null,
        chatOpenRequest: null,
      });
      usePreviewSearchStore.getState().setPreferredSurface('preview');
    },

    flush: () => {
      const { mode, studioWorkspaceId, canvasId, workspace } = get();
      if (mode === 'studio') {
        writeStudioWorkspace(studioWorkspaceId || 'default', workspace);
        return;
      }
      if (canvasId)
        writeWorkspace(
          canvasId,
          workspace,
          usePanelStore.getState().isRightCollapsed,
        );
    },

    openPreviewTarget: (target, options, beforeTabRemoved) => {
      const state = get();
      const opened = openTarget(state.workspace, target, options);
      if (!opened.tabId) return '';
      set(commitWorkspace(state, opened.workspace, beforeTabRemoved));
      if (options?.markReadIntent !== false) {
        get().markTabInteracted(opened.tabId);
        usePreviewSearchStore.getState().setPreferredSurface('preview');
      }
      return opened.tabId;
    },

    closeTab: (tabId, beforeTabRemoved) => {
      const state = get();
      const workspace = closeTab(state.workspace, tabId);
      set(commitWorkspace(state, workspace, beforeTabRemoved));
    },

    closeTabs: (tabId, scope, beforeTabRemoved) => {
      const state = get();
      const workspace = closeTabs(state.workspace, tabId, scope);
      set(commitWorkspace(state, workspace, beforeTabRemoved));
    },

    activateTab: (tabId) => {
      set({ workspace: activateTab(get().workspace, tabId) });
      get().markTabInteracted(tabId);
      usePreviewSearchStore.getState().setPreferredSurface('preview');
    },

    promoteTab: (tabId) =>
      set({ workspace: promoteTab(get().workspace, tabId) }),

    moveTab: (tabId, destination, beforeTabRemoved) => {
      const state = get();
      const workspace = moveTab(state.workspace, tabId, destination);
      set(commitWorkspace(state, workspace, beforeTabRemoved));
    },

    replaceTabTarget: (tabId, target) => {
      set({ workspace: replaceTabTarget(get().workspace, tabId, target) });
    },

    mergeGroups: (beforeTabRemoved) => {
      const state = get();
      const workspace = mergeGroups(state.workspace);
      set(commitWorkspace(state, workspace, beforeTabRemoved));
    },

    splitGroup: () => set({ workspace: splitGroup(get().workspace) }),
    closeEmptyGroup: (groupId) =>
      set({ workspace: closeEmptyGroup(get().workspace, groupId) }),

    setActiveGroup: (groupId) => {
      set({ workspace: setActiveGroup(get().workspace, groupId) });
      usePreviewSearchStore.getState().setPreferredSurface('preview');
    },

    setSplitRatio: (ratio) =>
      set({ workspace: setSplitRatio(get().workspace, ratio) }),

    requestNodeFocus: (tabId) =>
      set((state) => {
        const nonce = state.nodeFocusRequestSeq + 1;
        return {
          nodeFocusRequest: { tabId, nonce },
          nodeFocusRequestSeq: nonce,
        };
      }),

    consumeNodeFocusRequest: (tabId, nonce) =>
      set((state) =>
        state.nodeFocusRequest?.tabId === tabId &&
        state.nodeFocusRequest.nonce === nonce
          ? { nodeFocusRequest: null }
          : {},
      ),

    requestChatOpen: (tabId, position, turn) =>
      set((state) => {
        const nonce = state.chatOpenRequestSeq + 1;
        return {
          chatOpenRequest: {
            tabId,
            position,
            ...(turn ? { turn } : {}),
            nonce,
          },
          chatOpenRequestSeq: nonce,
        };
      }),

    consumeChatOpenRequest: (tabId, nonce) =>
      set((state) =>
        state.chatOpenRequest?.tabId === tabId &&
        state.chatOpenRequest.nonce === nonce
          ? { chatOpenRequest: null }
          : {},
      ),

    validate: (liveNodeIds, targetCanvasId) => {
      const state = get();
      const validatedCanvasId = targetCanvasId ?? state.canvasId;
      let { workspace } = state;
      if (!validatedCanvasId) return;
      for (const tab of Object.values(workspace.tabs)) {
        if (
          tab.target.kind !== 'node' ||
          tab.target.canvasId !== validatedCanvasId ||
          liveNodeIds.has(tab.target.nodeId)
        )
          continue;
        if (isNodeMovePending(validatedCanvasId, tab.target.nodeId)) continue;
        const owner = findObservedConversation(
          validatedCanvasId,
          tab.target.nodeId,
        );
        if (owner)
          workspace = replaceTabTarget(workspace, tab.id, {
            kind: 'conversation',
            ...owner,
          });
      }
      const validated = validateWorkspace(
        workspace,
        validatedCanvasId,
        liveNodeIds,
      );
      set(commitWorkspace(state, validated));
      collapseIfWorkspaceEmptied(
        state.workspace,
        validated,
        get(),
        get().flush,
      );
    },

    markPendingNodeMove: (canvasId, nodeIds) =>
      trackPendingMovedNodes(canvasId, nodeIds),

    closeMovedSourceNodes: (canvasId, movedNodeIds, beforeTabRemoved) => {
      const movedSet = new Set(Array.from(movedNodeIds).filter(Boolean));
      if (!canvasId || movedSet.size === 0) return;

      const state = get();
      if (state.mode === 'studio' || state.canvasId === canvasId) {
        const next = closeMovedNodeTabs(state.workspace, canvasId, movedSet);
        if (next !== state.workspace) {
          set(commitWorkspace(state, next, beforeTabRemoved));
          collapseIfWorkspaceEmptied(state.workspace, next, get(), get().flush);
        }
        if (state.mode === 'canvas') return;
      }

      const persisted = readWorkspace(canvasId);
      if (!persisted) return;
      const next = closeMovedNodeTabs(persisted, canvasId, movedSet);
      if (next === persisted) return;
      const nextCollapsed =
        Object.keys(next.tabs).length === 0
          ? true
          : (readWorkspaceCollapsed(canvasId) ?? true);
      writeWorkspace(canvasId, next, nextCollapsed);
    },
  }),
);

// ─── Selectors ──────────────────────────────────────────────────────────────

/** The active tab of the focused group, or `null` when the group is empty. */
export function selectActiveTab(
  state: PreviewWorkspaceState,
): PreviewTab | null {
  const { workspace } = state;
  const group = workspace.groups.find((g) => g.id === workspace.activeGroupId);
  const activeTabId = group?.activeTabId;
  return activeTabId ? (workspace.tabs[activeTabId] ?? null) : null;
}

/**
 * The node the focused group is showing, mirroring what `expandedNodeId`
 * meant before the workspace owned presentation. `null` while the focused
 * group shows an unbound Chat or nothing at all.
 */
export function selectActiveNodeId(
  state: PreviewWorkspaceState,
): string | null {
  const target = selectActiveTab(state)?.target;
  return target?.kind === 'node' ? target.nodeId : null;
}

/** The group currently rendering `tabId`, or `null` when it is not open. */
export function selectGroupOfTab(
  state: PreviewWorkspaceState,
  tabId: string,
): string | null {
  return groupOfTab(state.workspace, tabId)?.id ?? null;
}

/**
 * Whether a node of the loaded Canvas has a tab anywhere in the workspace.
 * Broader than "is being shown": a tab in the inactive group still owns
 * editor state its node must not be mutated behind.
 */
export function selectIsNodeOpen(
  state: PreviewWorkspaceState,
  nodeId: string,
  canvasId?: string,
): boolean {
  const targetCanvasId = canvasId ?? state.canvasId;
  if (!targetCanvasId) return false;
  return (
    findTabByTarget(state.workspace, {
      kind: 'node',
      canvasId: targetCanvasId,
      nodeId,
    }) !== null
  );
}
