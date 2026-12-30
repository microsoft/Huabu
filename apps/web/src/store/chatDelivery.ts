// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { UserRecord } from './chatRecords';
import type { ChatThreadState, QueuedAgentTurn } from './chatStore';
import type { ChatMessage } from './chatTypes';

type QueueRecord = UserRecord & { readonly attempt: QueuedAgentTurn };
const queueViews = new WeakMap<
  ChatThreadState['records'],
  { owner: string; rows: QueueRecord[] }
>();

export function visibleQueue(
  thread: ChatThreadState | undefined,
  owner: string,
) {
  if (!thread) return [];
  const cached = queueViews.get(thread.records);
  if (cached?.owner === owner) return cached.rows;
  const scoped = (record?: UserRecord): record is QueueRecord =>
    record?.attempt?.prepared.session.ownerCanvasId === owner;
  const rows: QueueRecord[] = [];
  for (const record of thread.records.values())
    if (record.placement === 'awaitingSteer' && scoped(record))
      rows.push(record);
  for (const id of thread.queueIds) {
    const record = thread.records.get(id);
    if (record?.placement === 'queue' && scoped(record)) rows.push(record);
  }
  queueViews.set(thread.records, { owner, rows });
  return rows;
}

export function transcriptDelivery(
  thread: ChatThreadState | undefined,
  owner: string,
) {
  const steer = visibleQueue(thread, owner).find(
    (record) => record.attempt.steer,
  );
  const head = thread?.queuedTurns[0];
  return {
    steerRequestId: owner ? steer?.requestId : undefined,
    // Without an Inbox the queue head itself opens the streaming POST.
    waitingForQueueHead:
      !owner &&
      head?.status === 'sending' &&
      thread?.records.get(thread.queueIds[0])?.placement === 'queue',
  };
}

function blockingStatus(inbox: QueuedAgentTurn['inbox']) {
  return inbox?.status === 'failed' || inbox?.status === 'uncertain'
    ? inbox.status
    : undefined;
}

export function queueBlocker(turns: readonly QueuedAgentTurn[], owner: string) {
  let head: QueuedAgentTurn['inbox'];
  for (const turn of turns) {
    if (turn.prepared.session.ownerCanvasId !== owner || !turn.inbox) continue;
    if (!head || turn.inbox.sequence < head.sequence) head = turn.inbox;
  }
  return blockingStatus(head);
}

export function canSteerInboxTurn(turn: QueuedAgentTurn) {
  return !turn.inbox || turn.inbox.status === 'pending';
}

export function queuePresentation(
  turns: readonly QueuedAgentTurn[],
  visible: readonly QueueRecord[],
  owner: string,
  controls: { paused: boolean; stopping: boolean; disabled: boolean },
) {
  const blocked = queueBlocker(turns, owner);
  const paused = controls.paused && turns.length > 0;
  return {
    blocked,
    paused,
    canResume:
      paused &&
      !blocked &&
      !controls.stopping &&
      !controls.disabled &&
      turns[0].status === 'pending',
    pending:
      !controls.paused &&
      !blocked &&
      !controls.stopping &&
      visible.some(
        ({ attempt }) =>
          !attempt.steer &&
          !attempt.steerAmbiguous &&
          !attempt.inboxError &&
          !blockingStatus(attempt.inbox),
      ),
  };
}

export function canRetryQueuedTurn(turn: QueuedAgentTurn) {
  return turn.serverOwned
    ? turn.inboxFailure === 'retryable'
    : !!turn.inboxError;
}

export function failedMessageActions(
  message: ChatMessage & { attempt?: QueuedAgentTurn },
) {
  if (message.role !== 'user' || message.delivery !== 'undelivered') return;
  const { failedInboxCanvasId, requestId } = message;
  return {
    retry: message.attempt?.inboxFailure !== 'removeOnly',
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
    issue: blockingStatus(turn.inbox),
    retryable,
    retry: !controls.stopping && !controls.disabled && retryable,
    steer:
      pending &&
      canSteerInboxTurn(turn) &&
      !turn.steerAmbiguous &&
      !turn.inboxError &&
      controls.streaming &&
      !controls.stopping,
    remove: pending && !(turn.serverOwned && controls.stopping),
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
