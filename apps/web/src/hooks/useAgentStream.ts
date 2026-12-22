// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback } from 'react';

import { createId } from '@huabu/shared';

import { toast } from '@/components/Common/Toast';
import { i18n } from '@/i18n';
import {
  selectThreadIsLoading,
  selectThreadTurnPhase,
  selectThreadPendingAttachments,
  selectThreadDraft,
  selectThreadMessages,
  selectThreadQuotedComments,
  selectThreadQueuedTurns,
  selectThreadExcludeCanvasSelection,
  useChatStore,
} from '@/store/chatStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import {
  captureAgentTurnSources,
  isTurnInFlight,
  mustQueueNewSend,
  createAgentTurnUserMessage,
  dispatchAgentTurn,
  prepareAgentTurn,
  prepareAgentTurnRetry,
  settleAgentTurnQueue,
  steerAgentTurn,
  stopAgentTurn,
} from './agentTurnController';
import {
  retryHistoryThroughInbox,
  retryQueuedTurn,
  withRetryReservation,
} from './agentTurnQueue';

import type { ChatSession } from './useChatSession';
import type { ChatMessage } from '@/store/chatTypes';
import type { AgentMode } from '@huabu/shared';

export { handleStreamEvent } from './agentTurnController';
export { registerAcpSessionMetaSink } from './acpSessionMetaSink';
export type { AcpSessionMetaStreamEvent } from './acpSessionMetaSink';

export interface AgentSubmitOptions {
  /**
   * The thread cannot take a send yet. `queue` holds the turn in the visible
   * queue (history is still loading); `wait` shows it as sent and dispatches it
   * once the transient state clears (Agent warm-up, a save in flight).
   */
  notReady?: 'queue' | 'wait';
  /** A built-in settings save is in flight; read them again at send. */
  settingsPending?: boolean;
  /** Interrupt the running turn and send this one next instead of queueing. */
  steer?: boolean;
}

export interface UseAgentStreamReturn {
  isLoading: boolean;
  setIsLoading: (threadId: string, loading: boolean) => void;
  startStream: (
    prompt: string,
    mode: AgentMode,
    invokedSkills?: string[],
    options?: AgentSubmitOptions,
  ) => Promise<void>;
  retryStream: (
    message: Extract<ChatMessage, { role: 'user' }>,
    mode: AgentMode,
  ) => Promise<void>;
  stopStream: () => void;
}

export function useAgentStream(
  session: ChatSession,
  previewTabId?: string,
): UseAgentStreamReturn {
  const isLoading = useChatStore((state) =>
    selectThreadIsLoading(state, session.threadId),
  );
  const setIsLoading = useChatStore((state) => state.setThreadLoading);
  const canDispatch = useCallback(() => {
    if (!previewTabId) return true;
    const target =
      usePreviewWorkspaceStore.getState().workspace.tabs[previewTabId]?.target;
    const view = session.conversationView;
    if (target?.kind === 'conversation' && view) {
      return (
        target.canvasId === session.ownerCanvasId &&
        target.nodeId === view.conversationOwner.nodeId &&
        target.threadId === session.threadId
      );
    }
    return view
      ? target?.kind === 'node' &&
          target.canvasId === view.presentationAnchor.canvasId &&
          target.nodeId === view.presentationAnchor.nodeId
      : target?.kind === 'chat' &&
          target.canvasId === session.canvasId &&
          target.threadId === session.threadId;
  }, [previewTabId, session]);
  const startStream = useCallback(
    async (
      prompt: string,
      mode: AgentMode,
      invokedSkills?: string[],
      options?: AgentSubmitOptions,
    ) => {
      const chat = useChatStore.getState();
      const quotedComments = selectThreadQuotedComments(chat, session.threadId);
      if (!prompt.trim() && !quotedComments.length) return;
      if (quotedComments.some((item) => !item.comment.trim())) return;
      const queuedTurns = selectThreadQueuedTurns(chat, session.threadId);
      const shouldQueue =
        options?.notReady === 'queue' || mustQueueNewSend(session);
      const draft = selectThreadDraft(chat, session.threadId);
      const excludeCanvasSelection = selectThreadExcludeCanvasSelection(
        chat,
        session.threadId,
      );
      const pending = selectThreadPendingAttachments(chat, session.threadId);
      const excerpt =
        session.canvasId === session.ownerCanvasId
          ? chat.selectionAttachment
          : null;
      const previousMessageId = selectThreadMessages(chat, session.threadId).at(
        -1,
      )?.id;
      let restoreDraft: (() => void) | undefined;
      try {
        const prepared = prepareAgentTurn({
          session,
          inputKind: 'text',
          content: prompt,
          mode,
          invokedSkills,
          quotedComments: quotedComments.length
            ? quotedComments.map(
                ({ quote, contextBefore, contextAfter, comment, source }) => ({
                  quote,
                  contextBefore,
                  contextAfter,
                  comment,
                  ...(source ? { source } : {}),
                }),
              )
            : undefined,
          sources: captureAgentTurnSources(
            session,
            excludeCanvasSelection
              ? { nodeIds: [], strokeSelection: {} }
              : undefined,
          ),
          attachments: [...pending, ...(excerpt ? [excerpt] : [])],
        });
        if (shouldQueue) {
          // Steering only means something while a turn is running; otherwise
          // the message is simply the next one.
          const steering = !!options?.steer && isTurnInFlight(session);
          const queuedTurnId = createId('queued-turn');
          chat.enqueueTurn(
            session.threadId,
            {
              id: queuedTurnId,
              prepared,
              status: 'pending',
              ...(options?.settingsPending ? { settingsPending: true } : {}),
              ...(steering ? { steer: true } : {}),
            },
            { front: steering },
          );
          // A message sent while a Stop is settling is what the user wants
          // next. Stop paused the queue so nothing old restarts by itself; with
          // nothing else queued this message is not such a turn, so let it go
          // as soon as the Stop is confirmed.
          if (
            queuedTurns.length === 0 &&
            selectThreadTurnPhase(chat, session.threadId) === 'stopping'
          ) {
            chat.setQueuePaused(session.threadId, false);
          }
          chat.consumeDraft(session.threadId, draft, quotedComments);
          chat.setExcludeCanvasSelection(session.threadId, false);
          chat.clearPendingAttachments(session.threadId);
          if (excerpt) chat.setSelectionAttachment(null);
          if (steering) void steerAgentTurn(session, queuedTurnId);
          settleAgentTurnQueue(session);
          return;
        }
        chat.setQueuePaused(session.threadId, false);
        let draftConsumed = true;
        let started = false;
        restoreDraft = () => {
          if (!draftConsumed) return;
          draftConsumed = false;
          const current = useChatStore.getState();
          const restored = current.restoreDraftIfEmpty(
            session.threadId,
            draft,
            quotedComments,
          );
          if (restored && excludeCanvasSelection)
            current.setExcludeCanvasSelection(session.threadId, true);
          if (restored) {
            for (const attachment of prepared.attachments ?? [])
              current.addPendingAttachment(session.threadId, attachment);
          }
          if (!restored && !started) {
            const messages = selectThreadMessages(current, session.threadId);
            const lastMessage = messages.at(-1);
            const hasRejection =
              lastMessage?.role === 'status' &&
              lastMessage.id !== previousMessageId;
            // A terminal status prevents reconnect from treating this local snapshot as an active turn.
            current.setMessages(session.threadId, [
              ...(hasRejection ? messages.slice(0, -1) : messages),
              createAgentTurnUserMessage(prepared),
              hasRejection
                ? lastMessage
                : {
                    id: createId('status'),
                    role: 'status',
                    status: 'interrupted',
                  },
            ]);
          }
        };
        chat.consumeDraft(session.threadId, draft, quotedComments);
        chat.setExcludeCanvasSelection(session.threadId, false);
        chat.clearPendingAttachments(session.threadId);
        if (excerpt) chat.setSelectionAttachment(null);
        const result = await dispatchAgentTurn(prepared, {
          canDispatch,
          waitUntilReady: options?.notReady === 'wait',
          settingsPending: options?.settingsPending,
          onStarted: () => {
            started = true;
          },
          onAccepted: () => {
            draftConsumed = false;
          },
          onAcceptanceRejected: restoreDraft,
        });
        // A send that got no answer keeps its message in the transcript, to be
        // confirmed or resent from there; the composer is left alone.
        if (result.status === 'unknown' || result.status === 'undelivered')
          draftConsumed = false;
        if (
          !result.accepted &&
          ((result.status === 'rejected' && !result.error) ||
            result.status === 'busy' ||
            result.status === 'stopped')
        )
          restoreDraft();
      } catch (error) {
        restoreDraft?.();
        toast(error instanceof Error ? error.message : String(error), {
          tone: 'danger',
        });
      }
    },
    [canDispatch, session],
  );
  const retryStream = useCallback(
    async (
      message: Extract<ChatMessage, { role: 'user' }>,
      mode: AgentMode,
    ) => {
      try {
        if (
          message.failedInboxCanvasId &&
          message.failedInboxCanvasId !== session.ownerCanvasId
        )
          return;
        const retryDirect = async () => {
          if (message.failedInboxCanvasId) {
            // The scoped refresh may have cleared ownership after a successful Remove.
            const current = selectThreadMessages(
              useChatStore.getState(),
              session.threadId,
            ).find((item) => item.id === message.id);
            if (
              current?.role !== 'user' ||
              current.requestId !== message.requestId ||
              current.delivery !== 'undelivered' ||
              current.failedInboxCanvasId
            )
              throw new Error(i18n.t('chat.historyRefreshFailed'));
          }
          const prepared = prepareAgentTurnRetry(session, message, mode);
          await dispatchAgentTurn(prepared, {
            canDispatch,
            retryOf: message.delivery === 'undelivered' ? message : undefined,
            onStarted: () => {
              // A retry that actually starts lifts the failure pause.
              useChatStore.getState().setQueuePaused(session.threadId, false);
            },
          });
        };
        if (
          message.historyTurnId &&
          message.delivery === 'undelivered' &&
          message.requestId
        ) {
          await retryHistoryThroughInbox(
            session,
            message.requestId,
            retryDirect,
          );
        } else if (message.failedInboxCanvasId && message.requestId) {
          await retryQueuedTurn(session, message.requestId);
        } else if (message.requestId) {
          await withRetryReservation(session, message.requestId, retryDirect);
        } else await retryDirect();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), {
          tone: 'danger',
        });
      }
    },
    [canDispatch, session],
  );
  const stopStream = useCallback(() => stopAgentTurn(session), [session]);
  return { isLoading, setIsLoading, startStream, retryStream, stopStream };
}
