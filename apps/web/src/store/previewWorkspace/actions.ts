// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { t } from 'i18next';

import { createId, isFileReference } from '@huabu/shared';

import { ApiError } from '@/api/_client';
import { getAgentConversationOwner } from '@/api/agent';
import { pageLifecycle } from '@/utils/pageLifecycle';

import {
  loadDefaultAgentBinding,
  toastConversationStartError,
} from '../acpProfilesStore';
import useCanvasStore from '../canvasStore';
import { rememberPreviewedAgent } from '../commentDestinationMemory';
import { createConversation } from '../conversationPreparation';
import { usePanelStore } from '../panelStore';
import { usePreviewSearchStore } from '../previewSearchStore';
import {
  addSpaceNode,
  ensureSpaceLoaded,
  executeSpaceCommands,
  getSpaceSnapshot,
} from '../spaceDocumentStore';
import { useWorkspaceStore } from '../workspaceStore';
import {
  groupOfTab,
  normalizePreviewTarget,
  resolveWorkspaceScopedCanvasId,
} from './model';
import { previewTargetKey } from './scrollMemory';
import { selectActiveTab, usePreviewWorkspaceStore } from './store';

import type { CanvasNodeId, FileReference } from '@huabu/shared';

export function addFileReferenceNode(
  canvasId: string,
  reference: FileReference,
  label: string,
): string {
  const space = getSpaceSnapshot(canvasId);
  if (!isFileReference(reference)) throw new Error(t('files.invalidReference'));
  if (!canvasId || space.isLoading) throw new Error(t('files.spaceChanged'));
  if (!space.canWrite) throw new Error(t('files.creationReadOnly'));
  const id = createId('node');
  addSpaceNode(canvasId, {
    id,
    nodeType: 'fileReference',
    data: {
      label,
      origin: { type: 'user-created' },
      fileReference: reference,
    },
    size: { width: 400, height: 180 },
  });
  if (!getSpaceSnapshot(canvasId).nodes.some((node) => node.id === id))
    throw new Error(t('files.creationFailed'));
  return id;
}

export function openFileReference(
  canvasId: string,
  reference: FileReference,
  label: string,
): string {
  const space = getSpaceSnapshot(canvasId);
  if (!isFileReference(reference)) throw new Error(t('files.invalidReference'));
  if (!canvasId || space.isLoading) throw new Error(t('files.spaceChanged'));
  const matches = space.nodes.filter(
    (node) =>
      node.type === 'fileReference' &&
      isFileReference(node.data.fileReference) &&
      node.data.fileReference.agentletId === reference.agentletId &&
      node.data.fileReference.path === reference.path,
  );
  const openMatch = Object.values(
    usePreviewWorkspaceStore.getState().workspace.tabs,
  )
    .sort((a, b) => b.lastActiveSeq - a.lastActiveSeq)
    .find(
      ({ target }) =>
        target.kind === 'node' &&
        target.canvasId === canvasId &&
        matches.some((node) => node.id === target.nodeId),
    );
  const nodeId =
    (openMatch?.target.kind === 'node' ? openMatch.target.nodeId : undefined) ??
    matches[0]?.id ??
    addFileReferenceNode(canvasId, reference, label);
  const fileTarget = normalizePreviewTarget({
    kind: 'file',
    canvasId,
    ...reference,
  });
  if (fileTarget) {
    usePreviewSearchStore
      .getState()
      .transferTarget(previewTargetKey(fileTarget), nodeId);
  }
  const tabId = openPreviewNode(nodeId, {
    canvasId,
    transient: false,
    focusEditor: false,
  });
  if (tabId) {
    usePreviewSearchStore.getState().setPreferredSurface('preview');
  }
  return tabId;
}

function findConversationTab(
  canvasId: string,
  threadId: string,
  nodeId?: string,
) {
  return Object.values(usePreviewWorkspaceStore.getState().workspace.tabs).find(
    ({ target }) =>
      target.canvasId === canvasId &&
      ((target.kind === 'conversation' && target.threadId === threadId) ||
        (target.kind === 'node' && target.nodeId === nodeId)),
  );
}

export async function openConversationThread(
  canvasId: string,
  threadId: string,
): Promise<string> {
  const preview = usePreviewWorkspaceStore.getState();
  const capturedWorkspaceId = useWorkspaceStore.getState().workspaceId;
  const assertOpenContextUnchanged = () => {
    const current = usePreviewWorkspaceStore.getState();
    const activeWorkspaceId = useWorkspaceStore.getState().workspaceId;
    if (
      activeWorkspaceId !== capturedWorkspaceId ||
      current.mode !== preview.mode ||
      (current.mode === 'canvas' && current.canvasId !== preview.canvasId) ||
      (current.mode === 'studio' &&
        (current.studioWorkspaceId !== preview.studioWorkspaceId ||
          (activeWorkspaceId !== null &&
            current.studioWorkspaceId !== activeWorkspaceId)))
    ) {
      throw new Error(
        'The active Space changed while opening the conversation',
      );
    }
  };
  const space = getSpaceSnapshot(canvasId);
  const node = !space.isLoading
    ? space.nodes.find(
        (item) => item.type === 'question' && item.data.threadId === threadId,
      )
    : undefined;
  const existing = findConversationTab(canvasId, threadId, node?.id);
  if (existing) {
    usePanelStore.getState().requestOpenRightPanel();
    preview.activateTab(existing.id);
    return existing.id;
  }
  if (node) return openSpaceConversation(canvasId, node.id, threadId);
  if (space.isLoading) {
    try {
      const owner = await getAgentConversationOwner(canvasId, threadId);
      assertOpenContextUnchanged();
      return openSpaceConversation(canvasId, owner.nodeId, threadId);
    } catch (error) {
      if (
        !(
          error instanceof ApiError &&
          error.code === 'conversation_owner_missing'
        )
      )
        throw error;
    }
  }
  assertOpenContextUnchanged();
  usePanelStore.getState().requestOpenRightPanel();
  return usePreviewWorkspaceStore
    .getState()
    .openPreviewTarget({ kind: 'chat', canvasId, threadId });
}

export function openSpaceConversation(
  canvasId: string,
  nodeId: string,
  threadId: string,
  options?: { openToSide?: boolean },
): string {
  const preview = usePreviewWorkspaceStore.getState();
  usePanelStore.getState().requestOpenRightPanel();
  const existing = findConversationTab(canvasId, threadId, nodeId);
  const tabId =
    existing?.id ??
    preview.openPreviewTarget(
      {
        kind: 'conversation',
        canvasId,
        nodeId,
        threadId,
      },
      options,
    );
  if (existing) preview.activateTab(existing.id);
  preview.requestChatOpen(tabId, 'bottom');
  return tabId;
}

export function openPreviewNode(
  nodeId: string,
  options?: {
    canvasId?: string;
    transient?: boolean;
    focusEditor?: boolean;
    markReadIntent?: boolean;
    openToSide?: boolean;
    groupId?: string;
    userInitiated?: boolean;
    /**
     * Do not move focus into the opened Preview, so the list the person clicked
     * in keeps it (a single click in Layers or Topics previews without taking
     * focus, as in a file explorer). Unlike `focusEditor: false` this keeps
     * Preview as the owner of find.
     */
    preserveFocus?: boolean;
  },
): string {
  const targetCanvasId =
    options?.canvasId || useCanvasStore.getState().canvasId;
  if (!targetCanvasId) return '';
  if (targetCanvasId !== useCanvasStore.getState().canvasId) {
    void ensureSpaceLoaded(targetCanvasId);
  }
  usePanelStore.getState().requestOpenRightPanel();
  const tabId = usePreviewWorkspaceStore.getState().openPreviewTarget(
    {
      kind: 'node',
      canvasId: targetCanvasId,
      nodeId,
    },
    {
      transient: options?.transient ?? true,
      markReadIntent: options?.markReadIntent,
      openToSide: options?.openToSide,
      groupId: options?.groupId,
    },
  );
  const openedNode = getSpaceSnapshot(targetCanvasId).nodes.find(
    (node) => node.id === nodeId,
  );
  if (tabId && options?.userInitiated) {
    rememberPreviewedAgent({
      kind: 'node',
      canvasId: targetCanvasId,
      nodeId,
    });
  }
  if (tabId && options?.focusEditor === false) {
    usePreviewSearchStore.getState().setPreferredSurface('canvas');
  } else if (tabId) {
    usePreviewSearchStore.getState().setPreferredSurface('preview');
  }
  if (
    tabId &&
    (openedNode?.type === 'note' || openedNode?.type === 'frame') &&
    options?.focusEditor !== false &&
    !options?.preserveFocus
  ) {
    usePreviewWorkspaceStore.getState().requestNodeFocus(tabId);
  } else if (
    tabId &&
    (options?.focusEditor === false || options?.preserveFocus)
  ) {
    // Either way nothing may move focus later: drop a request still pending
    // from an earlier open (an editor that was initializing).
    const preview = usePreviewWorkspaceStore.getState();
    const request = preview.nodeFocusRequest;
    if (request?.tabId === tabId) {
      preview.consumeNodeFocusRequest(tabId, request.nonce);
    }
  }
  return tabId;
}

/** Keep the PDF visible while reusing its owned notes view. */
export function openPdfNotes(pdfId: string, targetCanvasId?: string): string {
  const resolvedCanvasId = targetCanvasId || useCanvasStore.getState().canvasId;
  const space = getSpaceSnapshot(resolvedCanvasId);
  const pdf = space.nodes.find(
    (node) => node.id === pdfId && node.type === 'pdf',
  );
  if (!pdf) throw new Error('PDF not found');
  let noteId =
    typeof pdf.data.noteNodeId === 'string' ? pdf.data.noteNodeId : undefined;
  if (!noteId) {
    if (!space.canWrite) throw new Error(t('node.pdfNotesReadOnly'));
    executeSpaceCommands(resolvedCanvasId, [
      { type: 'INITIALIZE_PDF_NOTE', nodeId: pdfId as CanvasNodeId },
    ]);
    const updatedPdf = getSpaceSnapshot(resolvedCanvasId).nodes.find(
      (node) => node.id === pdfId,
    );
    noteId =
      typeof updatedPdf?.data.noteNodeId === 'string'
        ? updatedPdf.data.noteNodeId
        : undefined;
  }
  if (
    !noteId ||
    !getSpaceSnapshot(resolvedCanvasId).nodes.some(
      (node) => node.id === noteId && node.type === 'note',
    )
  )
    throw new Error('PDF note is unavailable');
  const sourceTab = openPreviewNode(pdfId, {
    canvasId: resolvedCanvasId,
    transient: false,
    focusEditor: false,
  });
  const preview = usePreviewWorkspaceStore.getState();
  const groupId = groupOfTab(preview.workspace, sourceTab)?.id;
  return openPreviewNode(noteId, {
    canvasId: resolvedCanvasId,
    transient: false,
    openToSide: true,
    groupId,
  });
}

function resolveDefaultOwnerCanvasId(
  preview = usePreviewWorkspaceStore.getState(),
): string {
  return (
    selectActiveTab(preview)?.target.canvasId ||
    preview.canvasId ||
    resolveWorkspaceScopedCanvasId(
      useCanvasStore.getState(),
      useWorkspaceStore.getState().workspaceId,
    )
  );
}

/** Opens the most recently used Chat, creating one when none exists. */
export async function openChat(targetCanvasId?: string): Promise<string> {
  const preview = usePreviewWorkspaceStore.getState();
  const canvasId = targetCanvasId || resolveDefaultOwnerCanvasId(preview);
  if (!canvasId) return '';

  const recentChat = Object.values(preview.workspace.tabs)
    .filter(
      (tab) => tab.target.kind === 'chat' && tab.target.canvasId === canvasId,
    )
    .sort((a, b) => b.lastActiveSeq - a.lastActiveSeq)[0];
  if (recentChat?.target.kind !== 'chat')
    return openNewChat(undefined, canvasId);
  const threadId = recentChat.target.threadId;

  usePanelStore.getState().requestOpenRightPanel();
  const tabId = preview.openPreviewTarget({ kind: 'chat', canvasId, threadId });
  usePanelStore.getState().requestFocusChatInput(threadId);
  return tabId;
}

/** Creates a Chat only after defaults load, without stealing a changed UI. */
export async function openNewChat(
  groupId?: string,
  targetCanvasId?: string,
): Promise<string> {
  const initial = usePreviewWorkspaceStore.getState();
  const canvasId = targetCanvasId || resolveDefaultOwnerCanvasId(initial);
  if (!canvasId) return '';
  // Space ids are scoped to a Workspace, so the same id after a Workspace
  // switch names a different Space.
  const workspaceId = useWorkspaceStore.getState().workspaceId;
  const inInitialSpace = () =>
    useWorkspaceStore.getState().workspaceId === workspaceId &&
    (usePanelStore.getState().isStudio ||
      useCanvasStore.getState().canvasId === canvasId);
  try {
    return await pageLifecycle.run('updating', async () => {
      const binding = await loadDefaultAgentBinding();
      const preview = usePreviewWorkspaceStore.getState();
      if (
        !inInitialSpace() ||
        preview.mode !== initial.mode ||
        preview.canvasId !== initial.canvasId ||
        preview.workspace !== initial.workspace
      ) {
        return '';
      }
      const group = preview.workspace.groups.find(
        (entry) => entry.id === (groupId ?? preview.workspace.activeGroupId),
      );
      if (!group) return '';
      const threadId = createConversation({ canvasId, binding });
      usePanelStore.getState().requestOpenRightPanel();
      const tabId = preview.openPreviewTarget(
        { kind: 'chat', canvasId, threadId },
        { groupId: group.id },
      );
      usePanelStore.getState().requestFocusChatInput(threadId);
      return tabId;
    });
  } catch (error) {
    // A missing Agent offers setup. The toast outlives this call, so its retry
    // opens the requested Chat only while the same Space is still open.
    toastConversationStartError(error, () => {
      if (inInitialSpace()) void openNewChat(groupId, canvasId);
    });
    return '';
  }
}

/** Follow a document link without consuming its source inspection tab. */
export function openPreviewUrl(
  href: string,
  sourceNodeId?: string,
  sourceThreadId?: string,
  sourceCanvasId?: string,
): string {
  const preview = usePreviewWorkspaceStore.getState();
  const source = sourceNodeId
    ? Object.values(preview.workspace.tabs).find(
        (tab) =>
          tab.target.kind === 'node' &&
          tab.target.nodeId === sourceNodeId &&
          (!sourceCanvasId || tab.target.canvasId === sourceCanvasId),
      )
    : sourceThreadId
      ? Object.values(preview.workspace.tabs).find(
          (tab) =>
            (tab.target.kind === 'chat' ||
              tab.target.kind === 'conversation') &&
            tab.target.threadId === sourceThreadId &&
            (!sourceCanvasId || tab.target.canvasId === sourceCanvasId),
        )
      : undefined;
  const canvasId =
    sourceCanvasId ||
    source?.target.canvasId ||
    resolveDefaultOwnerCanvasId(preview);
  if (!canvasId) return '';
  const target = normalizePreviewTarget({ kind: 'url', canvasId, url: href });
  if (!target) return '';
  const groupId = source
    ? groupOfTab(preview.workspace, source.id)?.id
    : undefined;
  if (source) {
    preview.promoteTab(source.id);
  }
  usePanelStore.getState().requestOpenRightPanel();
  return preview.openPreviewTarget(target, { groupId });
}

/**
 * Inspect a device file in the reusable Preview slot without creating a node.
 * A `source` names the conversation the file was opened from: its tab is made
 * permanent first, so the file takes a slot beside it instead of replacing the
 * conversation the user is reading. `canvasId: null` explicitly opens without
 * an owning Space instead of inferring one from the active tab or Canvas.
 */
export function openPreviewFile(
  file: {
    agentletId: string;
    path: string;
    deviceName?: string;
  },
  source?: { canvasId?: string | null; threadId?: string; nodeId?: string },
): string {
  const preview = usePreviewWorkspaceStore.getState();
  const sourceTab = source
    ? Object.values(preview.workspace.tabs).find(
        ({ target: open }) =>
          (!source.canvasId || open.canvasId === source.canvasId) &&
          ((!!source.threadId &&
            (open.kind === 'chat' || open.kind === 'conversation') &&
            open.threadId === source.threadId) ||
            (!!source.nodeId &&
              open.kind === 'node' &&
              open.nodeId === source.nodeId)),
      )
    : undefined;
  const canvasId =
    source?.canvasId === null
      ? undefined
      : source?.canvasId ||
        sourceTab?.target.canvasId ||
        resolveDefaultOwnerCanvasId(preview) ||
        undefined;
  const target = normalizePreviewTarget({
    kind: 'file',
    ...(canvasId ? { canvasId } : {}),
    ...file,
  });
  if (!target) return '';
  if (sourceTab) preview.promoteTab(sourceTab.id);
  usePanelStore.getState().requestOpenRightPanel();
  const tabId = preview.openPreviewTarget(target, {
    transient: true,
    groupId: sourceTab
      ? groupOfTab(preview.workspace, sourceTab.id)?.id
      : undefined,
  });
  if (tabId) {
    usePreviewSearchStore.getState().setPreferredSurface('preview');
  }
  return tabId;
}

/**
 * Close the node-free Preview of a device file. Once a reference node shows
 * the same file, the two tabs would only duplicate each other.
 */
export function closePreviewFile(
  file: {
    agentletId: string;
    path: string;
  },
  targetCanvasId: string | undefined,
): void {
  const preview = usePreviewWorkspaceStore.getState();
  const matches = Object.values(preview.workspace.tabs).filter(
    (tab) =>
      tab.target.kind === 'file' &&
      tab.target.agentletId === file.agentletId &&
      tab.target.path === file.path &&
      tab.target.canvasId === targetCanvasId,
  );
  for (const tab of matches) {
    preview.closeTab(tab.id);
  }
}

export function closeActivePreviewNode(): void {
  const preview = usePreviewWorkspaceStore.getState();
  const activeTab = selectActiveTab(preview);
  if (!activeTab) return;
  const target = activeTab?.target;
  if (target?.kind !== 'node') return;

  preview.closeTab(activeTab.id);
}
