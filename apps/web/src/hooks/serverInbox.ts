// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agentInboxApi } from '@/api/agentInbox';
import {
  selectThreadBinding,
  selectThreadSettings,
  useChatStore,
} from '@/store/chatStore';

import type { ChatSession } from './useChatSession';
import type { QueuedAgentTurn } from '@/store/chatStore';

export function hasServerInbox(
  session: Pick<ChatSession, 'ownerCanvasId'>,
): boolean {
  return Boolean(session.ownerCanvasId);
}

export async function refreshServerInbox(
  session: ChatSession,
  forceFullSnapshot = false,
): Promise<void> {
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
  const revision = forceFullSnapshot
    ? undefined
    : before.serverInboxPollRevision;
  const control = before.queueControlToken;
  const snapshot = await agentInboxApi.get(
    session.ownerCanvasId,
    session.threadId,
    revision,
  );
  useChatStore.setState((state) => {
    const thread = state.threadsById[session.threadId];
    if (
      !thread ||
      thread.serverInboxCanvasId !== session.ownerCanvasId ||
      thread.queueControlToken !== control ||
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
    const local = thread.queuedTurns.filter((turn) => !turn.serverOwned);
    const received = new Set(snapshot.messages.map((message) => message.id));
    const departed = thread.queuedTurns.some(
      (turn) => turn.serverOwned && !received.has(turn.id),
    );
    const changed =
      snapshot.revision > 0 && snapshot.revision !== thread.serverInboxRevision;
    const remote: QueuedAgentTurn[] = snapshot.messages.map((message) => {
      const previous = thread.queuedTurns.find(
        (turn) => turn.id === message.id,
      );
      const request = message.request;
      return {
        id: message.id,
        serverOwned: true,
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
    return {
      threadsById: {
        ...state.threadsById,
        [session.threadId]: {
          ...thread,
          queuePaused: snapshot.paused,
          serverInboxPollRevision: snapshot.revision,
          queuedTurns: [
            ...remote,
            ...local.filter((turn) => !received.has(turn.id)),
          ],
          ...(!thread.isStreaming
            ? {
                serverInboxRevision: snapshot.revision,
                ...(departed || changed ? { historyLoaded: false } : {}),
              }
            : {}),
        },
      },
    };
  });
}
