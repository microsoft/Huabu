// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createId } from '@huabu/shared';

import { dismissToast, toast } from '@/components/Common/Toast';
import {
  captureAgentTurnSources,
  dispatchAgentTurn,
  prepareAgentTurn,
  settleAgentTurnQueue,
  mustQueueNewSend,
} from '@/hooks/agentTurnController';
import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { selectThreadQuotedComments, useChatStore } from '@/store/chatStore';
import {
  isCommentScopeCurrent,
  rememberPreviewedAgent,
  useCommentDestinationMemory,
} from '@/store/commentDestinationMemory';
import { conversationViewForNode } from '@/store/conversationOwner';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  getSpaceSnapshot,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import type { ChatSession } from '@/hooks/useChatSession';
import type {
  AgentConversationView,
  AgentMode,
  QuotedComment,
} from '@huabu/shared';

export type QuotedCommentDestinationTarget =
  | {
      kind: 'agent';
      view: AgentConversationView;
      title: string;
    }
  | {
      kind: 'chat';
      canvasId: string;
      threadId: string;
      title: string;
    };

const SENT_COMMENT_TOAST_DURATION_MS = 5_000;
const pendingNotifications = new Map<string, () => void>();

function destinationIds(destination: QuotedCommentDestinationTarget): {
  canvasId: string;
  threadId: string;
  nodeId?: string;
} {
  if (destination.kind === 'agent') {
    const { canvasId, nodeId, threadId } = destination.view.conversationOwner;
    return { canvasId, threadId, nodeId };
  }
  return {
    canvasId: destination.canvasId,
    threadId: destination.threadId,
  };
}

function findVisibleDestinationTabId(
  canvasId: string,
  threadId: string,
  nodeId?: string,
): string | undefined {
  const preview = usePreviewWorkspaceStore.getState();
  if (usePanelStore.getState().isRightCollapsed) {
    return undefined;
  }
  for (const group of preview.workspace.groups) {
    const tabId = group.activeTabId;
    if (!tabId) continue;
    const target = preview.workspace.tabs[tabId]?.target;
    if (!target || target.canvasId !== canvasId) continue;
    if (
      (nodeId !== undefined &&
        target.kind === 'node' &&
        target.nodeId === nodeId) ||
      ((target.kind === 'chat' || target.kind === 'conversation') &&
        target.threadId === threadId)
    ) {
      return tabId;
    }
  }
  return undefined;
}

function isValidDestinationOwner(
  destination: QuotedCommentDestinationTarget,
  scope: ReturnType<typeof useCommentDestinationMemory.getState>['scope'],
): boolean {
  const canvas = useCanvasStore.getState();
  if (destination.kind === 'agent') {
    const { canvasId, nodeId, threadId } = destination.view.conversationOwner;
    if (canvas.pendingForkThreadIds[threadId]) return false;
    if (
      scope !== useCommentDestinationMemory.getState().scope ||
      useWorkspaceStore.getState().isSyncing
    ) {
      return false;
    }
    if (canvas.canvasId === canvasId) {
      return (
        !canvas.isLoading &&
        canvas.nodes.some(
          (node) =>
            node.type === 'question' &&
            node.id === nodeId &&
            node.data.threadId === threadId,
        )
      );
    }
    const pooledDoc = useSpaceDocumentStore.getState().documents[canvasId];
    if (pooledDoc && !pooledDoc.isLoading) {
      return (
        !pooledDoc.notFound &&
        pooledDoc.nodes.some(
          (node) =>
            node.type === 'question' &&
            node.id === nodeId &&
            node.data.threadId === threadId,
        )
      );
    }
    return true;
  }
  const { canvasId, threadId } = destination;
  return (
    isCommentScopeCurrent(canvasId, scope) &&
    Boolean(useChatStore.getState().threadsById[threadId]) &&
    !canvas.pendingForkThreadIds[threadId]
  );
}

function openCommentDestination(
  destination: QuotedCommentDestinationTarget,
  options?: { focusInput?: boolean },
): void {
  if (destination.kind === 'agent') {
    const { canvasId, nodeId, threadId } = destination.view.conversationOwner;
    const preview = usePreviewWorkspaceStore.getState();
    const isStudio = usePanelStore.getState().isStudio;
    const activeCanvasId = useCanvasStore.getState().canvasId;
    const existingConversation = Object.values(preview.workspace.tabs).find(
      ({ target }) =>
        target.canvasId === canvasId &&
        target.kind === 'conversation' &&
        target.threadId === threadId,
    );
    let tabId: string;
    if (existingConversation) {
      usePanelStore.getState().requestOpenRightPanel();
      preview.activateTab(existingConversation.id);
      rememberPreviewedAgent({ kind: 'node', canvasId, nodeId });
      tabId = existingConversation.id;
    } else if (!isStudio && activeCanvasId && canvasId !== activeCanvasId) {
      usePanelStore.getState().requestOpenRightPanel();
      tabId = preview.openPreviewTarget(
        { kind: 'conversation', canvasId, nodeId, threadId },
        { transient: false },
      );
    } else {
      tabId = openPreviewNode(nodeId, {
        canvasId,
        transient: false,
        focusEditor: false,
        userInitiated: true,
      });
    }
    usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
    if (options?.focusInput) {
      usePanelStore.getState().requestFocusChatInput(threadId);
    }
    return;
  }

  const { canvasId, threadId } = destination;
  usePanelStore.getState().requestOpenRightPanel();
  const tabId = usePreviewWorkspaceStore
    .getState()
    .openPreviewTarget({ kind: 'chat', canvasId, threadId });
  usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
  if (options?.focusInput) {
    usePanelStore.getState().requestFocusChatInput(threadId);
  }
}

function showDestinationNotification({
  key,
  message,
  duration,
  actionLabel,
  isStillValid,
  onAction,
}: {
  key: string;
  message: string;
  duration: number;
  actionLabel: string;
  isStillValid: () => boolean;
  onAction: () => void;
}): void {
  let cleanedUp = false;
  let toastId: string | null = null;
  const onChange = () => {
    if (!isStillValid()) cleanup();
  };
  const unsubscribeChat = useChatStore.subscribe(onChange);
  const unsubscribeCanvas = useCanvasStore.subscribe(onChange);
  const unsubscribeScope = useCommentDestinationMemory.subscribe(onChange);
  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    unsubscribeChat();
    unsubscribeCanvas();
    unsubscribeScope();
    if (pendingNotifications.get(key) === cleanup) {
      pendingNotifications.delete(key);
    }
    if (toastId !== null) {
      dismissToast(toastId);
    }
  }
  pendingNotifications.set(key, cleanup);
  toastId = toast(message, {
    duration,
    onDismiss: cleanup,
    action: {
      label: actionLabel,
      onClick: () => {
        onAction();
        cleanup();
      },
    },
  });
  if (cleanedUp) {
    dismissToast(toastId);
  }
}

export function revealQuotedCommentDraft(
  destination: QuotedCommentDestinationTarget,
) {
  const { canvasId, threadId, nodeId } = destinationIds(destination);
  const scope = useCommentDestinationMemory.getState().scope;
  const key = `${canvasId}\0${threadId}`;
  pendingNotifications.get(key)?.();
  const visibleTabId = findVisibleDestinationTabId(canvasId, threadId, nodeId);
  if (visibleTabId) {
    usePreviewWorkspaceStore.getState().requestChatOpen(visibleTabId, 'bottom');
    usePanelStore.getState().requestFocusChatInput(threadId);
    return;
  }
  const draftIds = new Set(
    selectThreadQuotedComments(useChatStore.getState(), threadId).map(
      (item) => item.draftId,
    ),
  );
  const validOwner = () => isValidDestinationOwner(destination, scope);
  const hasDraft = () =>
    selectThreadQuotedComments(useChatStore.getState(), threadId).some((item) =>
      draftIds.has(item.draftId),
    );
  showDestinationNotification({
    key,
    message: i18n.t('messages.commentStaged', { title: destination.title }),
    duration: 0,
    actionLabel: i18n.t('messages.viewCommentInput'),
    isStillValid: () => validOwner() && hasDraft(),
    onAction: () => {
      if (!validOwner() || !hasDraft()) {
        toast(i18n.t('messages.commentDestinationUnavailable'), {
          tone: 'warning',
        });
      } else {
        openCommentDestination(destination, { focusInput: true });
      }
    },
  });
}

export function revealSentQuotedComment(
  destination: QuotedCommentDestinationTarget,
) {
  const { canvasId, threadId, nodeId } = destinationIds(destination);
  const scope = useCommentDestinationMemory.getState().scope;
  const key = `${canvasId}\0${threadId}`;
  pendingNotifications.get(key)?.();
  const visibleTabId = findVisibleDestinationTabId(canvasId, threadId, nodeId);
  if (visibleTabId) {
    usePreviewWorkspaceStore.getState().requestChatOpen(visibleTabId, 'bottom');
    return;
  }
  const validOwner = () => isValidDestinationOwner(destination, scope);
  showDestinationNotification({
    key,
    message: i18n.t('messages.commentSent', { title: destination.title }),
    duration: SENT_COMMENT_TOAST_DURATION_MS,
    actionLabel: i18n.t('messages.viewCommentConversation'),
    isStillValid: validOwner,
    onAction: () => {
      if (!validOwner()) {
        toast(i18n.t('messages.commentDestinationUnavailable'), {
          tone: 'warning',
        });
      } else {
        openCommentDestination(destination, { focusInput: false });
      }
    },
  });
}

export function resolveChatSessionForThread(
  canvasId: string,
  threadId: string,
): ChatSession {
  const canvas = useCanvasStore.getState();
  const nodes =
    canvas.canvasId === canvasId
      ? canvas.nodes
      : getSpaceSnapshot(canvasId).nodes;
  const questionNode = nodes.find(
    (node) => node.type === 'question' && node.data.threadId === threadId,
  );
  const view =
    questionNode && questionNode.type === 'question'
      ? conversationViewForNode(questionNode, canvasId)
      : null;
  return {
    threadId,
    canvasId,
    ownerCanvasId: view ? view.conversationOwner.canvasId : canvasId,
    conversationView: view,
  };
}

export async function sendQuotedCommentDirect({
  session,
  mode,
  quotedComment,
  destination,
}: {
  session: ChatSession;
  mode: AgentMode;
  quotedComment: QuotedComment;
  destination?: QuotedCommentDestinationTarget;
}): Promise<void> {
  const cleanComment: QuotedComment = {
    quote: quotedComment.quote,
    contextBefore: quotedComment.contextBefore,
    contextAfter: quotedComment.contextAfter,
    comment: quotedComment.comment,
    ...(quotedComment.source ? { source: quotedComment.source } : {}),
  };
  let restored = false;
  const restoreToInput = () => {
    if (restored) return;
    restored = true;
    useChatStore.getState().addQuotedComment(session.threadId, cleanComment);
    if (destination) revealQuotedCommentDraft(destination);
    else usePanelStore.getState().requestFocusChatInput(session.threadId);
  };
  const returnUnsent = () => {
    if (restored) return;
    restoreToInput();
    // A destination's own notification already says where the comment went.
    if (!destination)
      toast(i18n.t('messages.commentSendFailedStaged'), { tone: 'warning' });
  };

  let prepared;
  try {
    prepared = prepareAgentTurn({
      session,
      inputKind: 'text',
      content: '',
      mode,
      quotedComments: [cleanComment],
      sources: captureAgentTurnSources(session, {
        nodeIds: [],
        strokeSelection: {},
      }),
      attachments: [],
    });
  } catch (error) {
    restoreToInput();
    toast(
      error instanceof Error && error.message
        ? error.message
        : i18n.t('messages.commentDestinationUnavailable'),
      { tone: 'warning' },
    );
    return;
  }

  const chat = useChatStore.getState();
  const queueTurn = () => {
    chat.enqueueTurn(session.threadId, {
      id: createId('queued-turn'),
      prepared,
      status: 'pending',
    });
    settleAgentTurnQueue(session);
  };
  if (mustQueueNewSend(session)) {
    queueTurn();
    if (destination) revealSentQuotedComment(destination);
    return;
  }

  chat.setQueuePaused(session.threadId, false);
  if (destination) revealSentQuotedComment(destination);
  const result = await dispatchAgentTurn(prepared, {
    waitUntilReady: true,
    onAcceptanceRejected: returnUnsent,
  });
  if (result.accepted) return;
  if (result.status === 'busy') {
    // Another turn claimed the thread while this one was getting ready.
    queueTurn();
  } else if (result.status === 'unknown' || result.status === 'undelivered') {
    // The transcript keeps this message and offers the resend, even if a later
    // answer says it never arrived.
    restored = true;
  } else if (
    (result.status === 'rejected' && !result.error) ||
    result.status === 'stopped'
  ) {
    returnUnsent();
  }
}
