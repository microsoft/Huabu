// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agentApi } from '@/api/agent';
import { agentInboxApi } from '@/api/agentInbox';
import { visibleQueue } from '@/store/chatDelivery';
import {
  invalidatedHistory,
  patchThread,
  selectThreadBinding,
  selectThreadSettings,
  useChatStore,
} from '@/store/chatStore';

import {
  getAcceptanceSink,
  getActiveRequest,
  latestAcceptanceSeq,
  turnKey,
} from './agentTurnRegistry';
import { hasPendingSteer } from './agentTurnSteer';

import type { ChatSession } from './useChatSession';
import type { QueuedAgentTurn } from '@/store/chatStore';
import type { InboxSnapshot } from '@huabu/shared';

export function hasServerInbox(
  session: Pick<ChatSession, 'ownerCanvasId'>,
): boolean {
  return Boolean(session.ownerCanvasId);
}

export async function removeInboxTurn(session: ChatSession, id: string) {
  await syncServerInbox(session, true, id);
}

export async function editInboxTurn(
  session: ChatSession,
  id: string,
  edit: Parameters<typeof agentInboxApi.edit>[3],
) {
  await syncServerInbox(session, true, undefined, () =>
    agentInboxApi.edit(session.ownerCanvasId, session.threadId, id, edit),
  );
}

export async function refreshServerInbox(
  session: ChatSession,
  forceFullSnapshot = false,
): Promise<InboxSnapshot | undefined> {
  const snapshot = await syncServerInbox(session, forceFullSnapshot);
  const { threadId, ownerCanvasId } = session;
  const thread = useChatStore.getState().threadsById[threadId];
  if (
    !ownerCanvasId ||
    thread?.serverInboxCanvasId !== ownerCanvasId ||
    thread.isStopping
  )
    return snapshot;
  // A lost POST reply need not change the Inbox revision. Check even on a 304.
  const waiting = visibleQueue(thread, ownerCanvasId).filter(
    ({ attempt }) => attempt.serverOwned && attempt.steerAmbiguous,
  );
  // Keep the shared refresh in flight until every sibling check has finished.
  const results = await Promise.allSettled(
    waiting.map(async ({ id, attempt }) => {
      const status = await agentApi.messageStatus(
        threadId,
        ownerCanvasId,
        attempt.id,
      );
      const chat = useChatStore.getState();
      const current = chat.threadsById[threadId];
      const record = current?.records.get(id);
      if (
        current?.serverInboxCanvasId !== ownerCanvasId ||
        current.queueControlToken !== thread.queueControlToken ||
        current.isStopping ||
        record?.attempt !== attempt
      )
        return;
      if (
        status.threadId !== threadId ||
        status.requestId !== attempt.id ||
        status.messageId !== attempt.id ||
        (status.received &&
          status.acceptance &&
          status.acceptance.threadId !== threadId)
      )
        throw new Error('Steer reconciliation returned no matching request');
      if (
        record.placement === 'queue' &&
        status.status === 'queued' &&
        !status.steerPending
      ) {
        chat.clearQueuedTurnSteer(threadId, attempt.id);
        return;
      }
      if (record.placement !== 'awaitingSteer') return;
      // A parent acceptance proves injection even if that turn later failed.
      if (
        status.received &&
        (status.acceptance ||
          status.turnAccepted ||
          status.status === 'cancelled' ||
          status.status === 'accepted' ||
          status.status === 'completed')
      )
        chat.removeQueuedTurn(threadId, attempt.id);
    }),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return snapshot;
}

async function syncServerInbox(
  session: ChatSession,
  forceFullSnapshot: boolean,
  removeId?: string,
  edit?: () => Promise<InboxSnapshot>,
): Promise<InboxSnapshot | undefined> {
  if (!hasServerInbox(session)) return;
  useChatStore.setState((state) => {
    const thread = state.threadsById[session.threadId];
    if (
      removeId ||
      edit ||
      !thread ||
      thread.serverInboxCanvasId === session.ownerCanvasId
    )
      return state;
    return patchThread(state, session.threadId, {
      serverInboxCanvasId: session.ownerCanvasId,
      ...(thread.serverInboxCanvasId !== undefined
        ? {
            messages: [],
            queuedTurns: [],
            historyPages: [],
            ...invalidatedHistory(thread),
          }
        : {}),
      serverInboxPollRevision: undefined,
      serverInboxRemovalRevision: undefined,
      serverInboxRevision: undefined,
      queueControlToken:
        thread.serverInboxCanvasId === undefined
          ? (thread.queueControlToken ?? Symbol())
          : Symbol(),
    });
  });
  const before = useChatStore.getState().threadsById[session.threadId];
  if (
    !before ||
    before.isStopping ||
    before.serverInboxCanvasId !== session.ownerCanvasId
  ) {
    if (edit)
      throw new Error('The conversation is no longer available for editing');
    return;
  }
  // A poll can record a revision while filtering the active direct request.
  // Recover that row even if the receipt refresh failed and nothing changed.
  const needsFullSnapshot =
    forceFullSnapshot ||
    before.messages.some(
      (message) =>
        message.role === 'user' &&
        message.delivery === 'confirming' &&
        (message.failedInboxCanvasId === session.ownerCanvasId ||
          (message.receivedInboxCanvasId === session.ownerCanvasId &&
            !before.queuedTurns.some(
              (turn) => turn.serverOwned && turn.id === message.requestId,
            ))),
    );
  const revision = needsFullSnapshot
    ? undefined
    : before.serverInboxPollRevision;
  const control = before.queueControlToken;
  const key = turnKey(session.ownerCanvasId, session.threadId);
  const acceptance = latestAcceptanceSeq(key);
  const snapshot = edit
    ? await edit()
    : removeId
      ? await agentInboxApi.remove(
          session.ownerCanvasId,
          session.threadId,
          removeId,
        )
      : await agentInboxApi.get(
          session.ownerCanvasId,
          session.threadId,
          revision,
        );
  let applied: InboxSnapshot | undefined;
  useChatStore.setState((state) => {
    const thread = state.threadsById[session.threadId];
    if (!thread || thread.serverInboxCanvasId !== session.ownerCanvasId)
      return state;
    // Stop and acceptance invalidate the snapshot, not a committed removal.
    const snapshotInvalidated =
      thread.queueControlToken !== control ||
      thread.isStopping ||
      latestAcceptanceSeq(key) !== acceptance;
    if (snapshotInvalidated && !removeId) return state;
    if (snapshot === null) {
      if (
        revision !== thread.serverInboxPollRevision ||
        thread.isStreaming ||
        thread.serverInboxPollRevision === thread.serverInboxRevision
      )
        return state;
      return patchThread(state, session.threadId, {
        serverInboxRevision: thread.serverInboxPollRevision,
        ...invalidatedHistory(thread),
      });
    }
    // A poll can observe the committed deletion before DELETE returns. Only
    // the receipt proves that the departed pending row was explicitly removed.
    const messages = removeId
      ? thread.messages.filter(
          (item) =>
            !(
              item.role === 'user' &&
              item.requestId === removeId &&
              !item.historyTurnId &&
              item.delivery === 'confirming'
            ),
        )
      : thread.messages;
    const removalRevision = thread.serverInboxRemovalRevision ?? 0;
    if (
      snapshotInvalidated ||
      snapshot.revision <
        Math.max(thread.serverInboxPollRevision ?? 0, removalRevision)
    ) {
      if (!removeId) return state;
      // Fence older polls without treating a discarded snapshot as fully read.
      return patchThread(
        state,
        session.threadId,
        {
          messages,
          queuedTurns: thread.queuedTurns.filter(
            (turn) => turn.id !== removeId,
          ),
          serverInboxRemovalRevision: Math.max(
            removalRevision,
            snapshot.revision,
          ),
        },
        { remove: removeId },
      );
    }
    applied = snapshot;
    const local = thread.queuedTurns.filter((turn) => !turn.serverOwned);
    const scoped = snapshot.messages.filter(
      (message) => message.threadId === session.threadId,
    );
    const received = new Set(scoped.map((message) => message.id));
    const departed = thread.queuedTurns.filter(
      (turn) => turn.serverOwned && !received.has(turn.id),
    );
    const changed =
      snapshot.revision > 0 && snapshot.revision !== thread.serverInboxRevision;
    // The direct POST already owns a transcript bubble. Receipt can precede
    // acceptance by several polls, including a pending or dispatching row.
    const direct = getActiveRequest(key) ?? getAcceptanceSink(key)?.requestId;
    const byRequest = new Map(
      thread.queuedTurns.map((turn) => [turn.id, turn]),
    );
    const remote: QueuedAgentTurn[] = scoped
      .filter(
        (message) => message.id !== direct || message.status === 'uncertain',
      )
      .map((message) => {
        const previous = byRequest.get(message.id);
        const request = message.request;
        return {
          id: message.id,
          serverOwned: true,
          editable: message.source === 'chat' && !!request,
          inbox: { sequence: message.sequence, status: message.status },
          steerAmbiguous:
            previous?.steerAmbiguous &&
            (message.status === 'pending' || message.status === 'dispatching'),
          steer:
            previous?.steer &&
            (!snapshot.paused || hasPendingSteer(message.id, key)) &&
            (message.status === 'pending' || message.status === 'dispatching'),
          inboxFailure:
            message.status === 'failed'
              ? message.source === 'chat' && request
                ? 'retryable'
                : 'removeOnly'
              : undefined,
          status: message.status === 'dispatching' ? 'sending' : 'pending',
          inboxError: message.error,
          prepared:
            previous && request && message.edited
              ? {
                  ...previous.prepared,
                  content: message.content,
                  quotedComments: request.quotedComments,
                }
              : (previous?.prepared ?? {
                  session,
                  inputKind: request?.inputKind ?? 'text',
                  content: message.content,
                  mode: request?.mode ?? 'operate',
                  agentBinding:
                    request?.agentBinding ??
                    selectThreadBinding(state, session.threadId),
                  settings: selectThreadSettings(state, session.threadId),
                  sources: {
                    canvasId: session.ownerCanvasId,
                    canvasContext: request?.canvasContext ?? {
                      selectedNodes: [],
                    },
                  },
                  attachments: request?.attachments,
                  quotedComments: request?.quotedComments,
                  invokedSkills: request?.invokedSkills,
                  inkResources: request?.inkResources,
                  groundingVisual: request?.groundingVisual,
                }),
        };
      });
    const awaitingHistory = thread.messages.some(
      (message) =>
        message.role === 'user' &&
        message.receivedInboxCanvasId === session.ownerCanvasId &&
        message.requestId &&
        !received.has(message.requestId),
    );
    return patchThread(
      state,
      session.threadId,
      {
        messages,
        queuePaused: snapshot.paused,
        serverInboxPollRevision: snapshot.revision,
        serverInboxRemovalRevision: undefined,
        queuedTurns: [
          ...remote,
          ...local.filter((turn) => !received.has(turn.id)),
        ],
        ...(!thread.isStreaming
          ? {
              serverInboxRevision: snapshot.revision,
              ...(departed.length || changed || awaitingHistory
                ? invalidatedHistory(thread)
                : {}),
            }
          : {}),
      },
      removeId ? { remove: removeId } : undefined,
    );
  });
  return applied;
}
