// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createAgentTurnUserMessage } from './chatUserMessage';

import type { ChatThreadState, QueuedAgentTurn } from './chatStore';
import type { ChatMessage } from './chatTypes';

type User = Extract<ChatMessage, { role: 'user' }>;
export type UserRecord = User & {
  /** Exact transport snapshot, including sources that history cannot reconstruct. */
  readonly attempt?: QueuedAgentTurn;
  readonly previousRequests?: readonly string[];
  readonly placement: 'queue' | 'transcript' | 'awaitingSteer';
};

export type AttemptChange =
  | { from: string; to: string }
  | { remove: string }
  | { clearSteer: string };

export function requestIndex(thread?: ChatThreadState) {
  const requests = new Map<string, UserRecord>();
  const retired = new Set<string>();
  for (const record of thread?.records.values() ?? []) {
    if (record.requestId) requests.set(record.requestId, record);
    if (record.attempt) requests.set(record.attempt.id, record);
    for (const id of record.previousRequests ?? []) retired.add(id);
  }
  return { requests, retired };
}

export function replacedRequest(thread: ChatThreadState, requestId: string) {
  for (const record of thread.records.values())
    if (record.previousRequests?.includes(requestId)) return true;
  return false;
}

/** The transcript references records directly. Only queueIds determines FIFO membership. */
export function reconcileRecords(
  thread: ChatThreadState,
  patch: Partial<ChatThreadState>,
  change?: AttemptChange,
): ChatThreadState {
  const retry = change && 'from' in change ? change : undefined;
  const next = { ...thread, ...patch };
  const records = new Map<string, UserRecord>();
  const aliases = new Map<string, string>();
  const owner = next.serverInboxCanvasId;
  const switched =
    thread.serverInboxCanvasId !== undefined &&
    thread.serverInboxCanvasId !== owner;
  const { requests, retired } = requestIndex(switched ? undefined : thread);
  if (retry) retired.add(retry.from);
  const queueIds: string[] = [];
  const queued = new Map<string, UserRecord>();
  for (const turn of next.queuedTurns) {
    if (retired.has(turn.id) || queued.has(turn.id)) continue;
    if (owner !== undefined && turn.prepared.session.ownerCanvasId !== owner)
      continue;
    const replaces = retry?.to === turn.id ? retry.from : undefined;
    const previous = requests.get(replaces ?? turn.id);
    const record: UserRecord =
      previous?.attempt === turn && previous.placement === 'queue'
        ? previous
        : {
            ...createAgentTurnUserMessage(turn.prepared, previous?.id),
            placement: 'queue',
            requestId: turn.id,
            previousRequests: replaces
              ? [...(previous?.previousRequests ?? []), replaces]
              : previous?.previousRequests,
            attempt: turn,
          };
    queued.set(turn.id, record);
  }
  const messages: ChatMessage[] = [];
  for (const item of switched ? [] : next.messages) {
    if (item.role !== 'user') {
      messages.push(item);
      continue;
    }
    const request = item.requestId;
    if (request && retired.has(request)) continue;
    const pending = queued.get(item.queuedTurnId ?? request ?? '');
    const previous =
      (request && requests.get(request)) || thread.records.get(item.id);
    const id = pending?.id ?? previous?.id ?? item.id;
    if (item.id !== id) aliases.set(item.id, id);
    if (records.has(id)) continue;
    if (
      owner &&
      item.receivedInboxCanvasId &&
      item.receivedInboxCanvasId !== owner
    )
      continue;
    if (
      pending &&
      !item.historyTurnId &&
      pending.attempt?.status === 'pending' &&
      (item.queuedTurnId ||
        item.receivedInboxCanvasId ||
        (item.delivery === 'confirming' &&
          !(pending.attempt.inboxFailure && item.failedInboxCanvasId)))
    )
      continue;
    const replacing =
      previous?.requestId &&
      request &&
      previous.requestId !== request &&
      !item.historyTurnId;
    const previousRequests =
      replacing && previous.requestId
        ? [...(previous.previousRequests ?? []), previous.requestId]
        : previous?.previousRequests;
    const attempt = pending?.attempt;
    if (
      item === previous &&
      previous.attempt === attempt &&
      !patch.queuedTurns
    ) {
      records.set(id, previous);
      messages.push(previous);
      continue;
    }
    const failed =
      attempt?.inboxFailure &&
      (item.delivery === 'undelivered' ||
        (item.failedInboxCanvasId === owner && !!owner));
    const record: UserRecord = {
      ...item,
      id,
      placement: 'transcript',
      ...(patch.queuedTurns && !attempt && item.receivedInboxCanvasId
        ? { receivedInboxCanvasId: undefined }
        : {}),
      previousRequests,
      attempt:
        (!item.historyTurnId && (item.delivery || item.queuedTurnId)) || failed
          ? attempt
          : undefined,
      ...(failed
        ? {
            delivery: 'undelivered',
            sendingSince: undefined,
            failedInboxCanvasId: owner,
            deliveryError: attempt.inboxError ?? item.deliveryError,
          }
        : item.failedInboxCanvasId &&
            !attempt &&
            patch.serverInboxPollRevision !== undefined
          ? { failedInboxCanvasId: undefined }
          : {}),
    };
    records.set(id, record);
    if (request) requests.set(request, record);
    messages.push(record);
  }
  if (!switched) {
    for (const record of thread.records.values()) {
      const { id, attempt } = record;
      if (
        !attempt?.serverOwned ||
        records.has(id) ||
        queued.has(attempt.id) ||
        retired.has(attempt.id)
      )
        continue;
      if (change && 'remove' in change && change.remove === attempt.id)
        continue;
      // Polling may have removed the FIFO entry before the Steer reply was lost.
      if (
        record.placement === 'awaitingSteer' &&
        change &&
        'clearSteer' in change &&
        change.clearSteer === attempt.id
      ) {
        records.set(id, {
          ...record,
          attempt: { ...attempt, steer: false, steerAmbiguous: true },
        });
        continue;
      }
      if (
        record.placement === 'awaitingSteer' ||
        ((attempt.steer || attempt.steerAmbiguous) &&
          patch.serverInboxPollRevision !== undefined)
      ) {
        records.set(id, { ...record, placement: 'awaitingSteer' });
        continue;
      }
      if (patch.serverInboxPollRevision === undefined) continue;
      // A missing row does not tell us whether the agent took it.
      const waiting: UserRecord = {
        ...record,
        placement: 'transcript',
        attempt: undefined,
        delivery: 'confirming',
      };
      records.set(id, waiting);
      messages.push(waiting);
    }
  }
  for (const record of queued.values()) {
    const existing = records.get(record.id);
    if (!existing) records.set(record.id, record);
    if (!existing || existing.attempt) queueIds.push(record.id);
  }
  if ((aliases.size || retry) && next.historyPages)
    next.historyPages = next.historyPages.map((page) => ({
      ...page,
      requestIds: page.requestIds
        ?.filter(([request]) => request !== retry?.from)
        .map(([request, id, turn]) => [request, aliases.get(id) ?? id, turn]),
      messageIds: [
        ...new Set(
          page.messageIds
            .filter(
              (id) =>
                !retry || thread.records.get(id)?.requestId !== retry.from,
            )
            .map((id) => aliases.get(id) ?? id),
        ),
      ],
    }));
  const turns = queueIds.flatMap((id) => records.get(id)?.attempt ?? []);
  return {
    ...next,
    records,
    queueIds,
    messages,
    queuedTurns:
      turns.length === thread.queuedTurns.length &&
      turns.every((turn, index) => turn === thread.queuedTurns[index])
        ? thread.queuedTurns
        : turns,
  };
}
