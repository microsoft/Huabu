// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ChatThreadState, QueuedAgentTurn } from './chatStore';
import type { ChatMessage } from './chatTypes';

function scopedSteers(thread: ChatThreadState, owner: string) {
  return thread.serverInboxCanvasId === owner
    ? thread.steerHandoffs
    : undefined;
}

/** History and the Inbox can arrive in either order. Never match prompt text. */
export function visibleQueue(
  thread: ChatThreadState | undefined,
  owner: string,
) {
  if (!thread) return [];
  const handoffs = scopedSteers(thread, owner);
  const turns = handoffs
    ? [...handoffs, ...thread.queuedTurns]
    : thread.queuedTurns;
  if (!turns.length) return turns;
  const shown = new Set<string>();
  for (const message of thread.messages) {
    if (message.role !== 'user') continue;
    if (message.queuedTurnId) shown.add(message.queuedTurnId);
    if (
      message.requestId &&
      (message.historyTurnId ||
        message.receivedInboxCanvasId === owner ||
        message.failedInboxCanvasId === owner)
    )
      shown.add(message.requestId);
  }
  return turns.filter(
    (turn) =>
      (turn.inboxError && !turn.retryableInboxFailure) ||
      (!turn.serverOwned && turn.status === 'pending') ||
      !shown.has(turn.id),
  );
}

export function transcriptDelivery(
  thread: ChatThreadState | undefined,
  owner: string,
) {
  const steer =
    thread &&
    (scopedSteers(thread, owner)?.[0] ??
      thread.queuedTurns.find((turn) => turn.steer));
  const head = thread?.queuedTurns[0];
  return {
    retryHandoffs:
      thread?.serverInboxCanvasId === owner ? thread.retryHandoffs : undefined,
    steerRequestId:
      owner && steer?.prepared.session.ownerCanvasId === owner
        ? steer.id
        : undefined,
    // Without an Inbox the queue head itself opens the streaming POST.
    waitingForQueueHead:
      !owner &&
      head?.status === 'sending' &&
      !thread?.messages.some(
        (message) =>
          message.role === 'user' && message.queuedTurnId === head.id,
      ),
  };
}

export function canRetryQueuedTurn(turn: QueuedAgentTurn) {
  return (
    !!turn.inboxError && (!turn.serverOwned || !!turn.retryableInboxFailure)
  );
}

export function failedMessageActions(message: ChatMessage) {
  if (message.role !== 'user' || message.delivery !== 'undelivered') return;
  const { failedInboxCanvasId, requestId } = message;
  return {
    remove:
      failedInboxCanvasId && requestId
        ? ([failedInboxCanvasId, requestId] as const)
        : undefined,
  };
}

export function queueActions(
  turn: QueuedAgentTurn,
  controls: { streaming: boolean; stopping: boolean; disabled: boolean },
) {
  const pending = turn.status === 'pending' && !turn.steer;
  const retryable = canRetryQueuedTurn(turn);
  return {
    retryable,
    retry: !controls.stopping && !controls.disabled && retryable,
    steer:
      pending && !turn.inboxError && controls.streaming && !controls.stopping,
    remove: pending,
  };
}

export function responseState(
  messages: readonly ChatMessage[],
  loading: boolean,
  stopping: boolean,
) {
  const last = messages.at(-1);
  const sendingSince = last?.role === 'user' ? last.sendingSince : undefined;
  const pending = loading
    ? messages.findLast((message) => message.role !== 'status')
    : undefined;
  const pendingAssistantId =
    pending?.role === 'assistant' ? pending.id : undefined;
  const streamingAssistantId = stopping ? undefined : pendingAssistantId;
  return {
    pendingAssistantId,
    streamingAssistantId,
    sendingSince,
    showResponse:
      !stopping &&
      !streamingAssistantId &&
      (sendingSince !== undefined ||
        (loading && !(last?.role === 'user' && last.delivery))),
  };
}
