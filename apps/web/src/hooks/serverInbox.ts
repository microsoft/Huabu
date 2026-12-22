// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agentInboxApi } from '@/api/agentInbox';
import {
  pendingHistoryHandoffs,
  reconcileInboxFailures,
} from '@/store/chatHistoryCache';
import {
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

import type { ChatSession } from './useChatSession';
import type { QueuedAgentTurn } from '@/store/chatStore';
import type { InboxSnapshot } from '@huabu/shared';

export function hasServerInbox(
  session: Pick<ChatSession, 'ownerCanvasId'>,
): boolean {
  return Boolean(session.ownerCanvasId);
}

export async function removeInboxTurn(session: ChatSession, id: string) {
  await agentInboxApi.remove(session.ownerCanvasId, session.threadId, id);
  const chat = useChatStore.getState();
  const thread = chat.threadsById[session.threadId];
  if (
    thread?.serverInboxCanvasId === session.ownerCanvasId &&
    thread.retryHandoffs?.some((retry) => retry.id === id)
  )
    chat.removeQueuedTurn(session.threadId, id);
  await refreshServerInbox(session, true);
}

export async function refreshServerInbox(
  session: ChatSession,
  forceFullSnapshot = false,
): Promise<InboxSnapshot | undefined> {
  if (!hasServerInbox(session)) return;
  useChatStore.setState((state) => {
    const thread = state.threadsById[session.threadId];
    if (!thread || thread.serverInboxCanvasId === session.ownerCanvasId)
      return state;
    return {
      threadsById: {
        ...state.threadsById,
        [session.threadId]: {
          ...thread,
          serverInboxCanvasId: session.ownerCanvasId,
          steerHandoffs: undefined,
          retryHandoffs: undefined,
          serverInboxPollRevision: undefined,
          serverInboxRevision: undefined,
          queueControlToken:
            thread.serverInboxCanvasId === undefined
              ? (thread.queueControlToken ?? Symbol())
              : Symbol(),
        },
      },
    };
  });
  const before = useChatStore.getState().threadsById[session.threadId];
  if (!before || before.isStopping) return;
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
  const snapshot = await agentInboxApi.get(
    session.ownerCanvasId,
    session.threadId,
    revision,
  );
  let applied: InboxSnapshot | undefined;
  useChatStore.setState((state) => {
    const thread = state.threadsById[session.threadId];
    if (
      !thread ||
      thread.serverInboxCanvasId !== session.ownerCanvasId ||
      thread.queueControlToken !== control ||
      latestAcceptanceSeq(key) !== acceptance ||
      thread.isStopping
    )
      return state;
    if (snapshot === null) {
      if (
        revision !== thread.serverInboxPollRevision ||
        thread.isStreaming ||
        thread.serverInboxPollRevision === thread.serverInboxRevision
      )
        return state;
      return {
        threadsById: {
          ...state.threadsById,
          [session.threadId]: {
            ...thread,
            serverInboxRevision: thread.serverInboxPollRevision,
            historyLoaded: false,
          },
        },
      };
    }
    if (snapshot.revision < (thread.serverInboxPollRevision ?? 0)) return state;
    applied = snapshot;
    const local = thread.queuedTurns.filter((turn) => !turn.serverOwned);
    const received = new Set(snapshot.messages.map((message) => message.id));
    const departed = thread.queuedTurns.filter(
      (turn) => turn.serverOwned && !received.has(turn.id),
    );
    // A Steer may leave the Inbox before its history page arrives. Only keep
    // its display row, never a turn the queue could dispatch a second time.
    const steerHandoffs = pendingHistoryHandoffs(
      [
        ...(thread.steerHandoffs ?? []).filter(
          (turn) => !received.has(turn.id),
        ),
        ...departed.filter(
          (turn) =>
            turn.steer &&
            turn.prepared.session.ownerCanvasId === session.ownerCanvasId,
        ),
      ],
      thread.messages,
    );
    const changed =
      snapshot.revision > 0 && snapshot.revision !== thread.serverInboxRevision;
    // The direct POST already owns a transcript bubble. Receipt can precede
    // acceptance by several polls, including a pending or dispatching row.
    const direct = getActiveRequest(key) ?? getAcceptanceSink(key)?.requestId;
    const remote: QueuedAgentTurn[] = snapshot.messages
      .filter(
        (message) => message.id !== direct || message.status === 'uncertain',
      )
      .map((message) => {
        const previous = thread.queuedTurns.find(
          (turn) =>
            turn.id === message.id &&
            turn.prepared.session.ownerCanvasId === session.ownerCanvasId,
        );
        const request = message.request;
        return {
          id: message.id,
          serverOwned: true,
          steer:
            previous?.steer &&
            !snapshot.paused &&
            (message.status === 'pending' || message.status === 'dispatching'),
          retryableInboxFailure:
            message.status === 'failed' &&
            message.source === 'chat' &&
            !!request,
          status: message.status === 'dispatching' ? 'sending' : 'pending',
          inboxError: message.error,
          prepared: previous?.prepared ?? {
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
              canvasContext: request?.canvasContext ?? { selectedNodes: [] },
            },
            attachments: request?.attachments,
            quotedComments: request?.quotedComments,
            invokedSkills: request?.invokedSkills,
            inkResources: request?.inkResources,
            groundingVisual: request?.groundingVisual,
          },
        };
      });
    let awaitingHistory = false;
    let transcript = thread.messages;
    for (const message of thread.messages) {
      if (
        message.role !== 'user' ||
        message.receivedInboxCanvasId !== session.ownerCanvasId
      )
        continue;
      const row = snapshot.messages.find(
        (item) => item.id === message.requestId,
      );
      if (row?.status === 'dispatching') continue;
      if (row) {
        transcript = transcript.filter((item) => item !== message);
      } else {
        // Absence isn't acceptance. keepUnsentMessages retains the bubble
        // until history supplies a persisted turn with this request ID.
        awaitingHistory = true;
        transcript = transcript.map((item) =>
          item === message
            ? { ...message, receivedInboxCanvasId: undefined }
            : item,
        );
      }
    }
    const messages = reconcileInboxFailures(
      transcript,
      remote,
      session.ownerCanvasId,
    );
    return {
      threadsById: {
        ...state.threadsById,
        [session.threadId]: {
          ...thread,
          messages,
          queuePaused: snapshot.paused,
          serverInboxPollRevision: snapshot.revision,
          steerHandoffs,
          queuedTurns: [
            ...remote,
            ...local.filter((turn) => !received.has(turn.id)),
          ],
          ...(!thread.isStreaming
            ? {
                serverInboxRevision: snapshot.revision,
                ...(departed.length || changed || awaitingHistory
                  ? { historyLoaded: false }
                  : {}),
              }
            : {}),
        },
      },
    };
  });
  return applied;
}
