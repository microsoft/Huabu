// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agentApi, type AgentStreamCallbacks } from '@/api/agent';
import { replacedRequest } from '@/store/chatRecords';
import {
  selectThreadQueuedTurns,
  selectThreadTurnPhase,
  useChatStore,
} from '@/store/chatStore';

import { hasAgentStreamClaim } from './agentStreamCoordinator';

import type { ChatSession } from '@/hooks/useChatSession';

export type AgentTurnAccepted = Parameters<
  NonNullable<AgentStreamCallbacks['onAccepted']>
>[0];

export type AgentTurnAcceptance = AgentTurnAccepted | { requestId: string };

/**
 * Per-thread bookkeeping for the request a turn is currently on: the sink that
 * waits for the server to accept it, the function that cancels its preparation,
 * the request id a Stop must name, and the newest acceptance seen. All keyed by
 * `turnKey`.
 */
export interface TurnAcceptanceSink {
  receive?: () => void;
  requestId: string;
  afterTurnStartSeq: number;
  accept: (accepted: AgentTurnAcceptance) => void;
  reject: () => void;
}
const turnAcceptanceSinks = new Map<string, TurnAcceptanceSink>();
const preparingTurnCancellations = new Map<string, () => void>();
const activeTurnRequests = new Map<string, string>();
const latestAcceptanceSeqByThread = new Map<string, number>();
export function turnKey(canvasId: string, threadId: string): string {
  return `${canvasId}\0${threadId}`;
}

export function observeAgentTurnAcceptance(
  canvasId: string,
  accepted: AgentTurnAccepted,
): void {
  const key = turnKey(canvasId, accepted.threadId);
  const latestSeq = latestAcceptanceSeqByThread.get(key) ?? 0;
  if (accepted.turnStartSeq <= latestSeq) return;
  latestAcceptanceSeqByThread.set(key, accepted.turnStartSeq);
  const sink = turnAcceptanceSinks.get(key);
  if (accepted.requestId && sink?.requestId !== accepted.requestId) return;
  if (!sink || accepted.turnStartSeq <= sink.afterTurnStartSeq) return;
  sink.accept(accepted);
  if (turnAcceptanceSinks.get(key) === sink) {
    turnAcceptanceSinks.delete(key);
  }
}

export function rejectAgentTurnAcceptance(
  canvasId: string,
  threadId: string,
): void {
  const key = turnKey(canvasId, threadId);
  const sink = turnAcceptanceSinks.get(key);
  if (!sink) return;
  turnAcceptanceSinks.delete(key);
  try {
    sink.reject();
  } catch (error) {
    console.error('Agent acceptance rejection callback failed', error);
  }
}

export function hasUnreconciledAgentTurn(
  canvasId: string,
  threadId: string,
): boolean {
  const key = turnKey(canvasId, threadId);
  return turnAcceptanceSinks.has(key) && !activeTurnRequests.has(key);
}

export async function reconcileAgentTurnAfterReconnect(
  canvasId: string,
  threadId: string,
): Promise<void> {
  const key = turnKey(canvasId, threadId);
  const sink = turnAcceptanceSinks.get(key);
  if (!sink || activeTurnRequests.has(key)) return;
  const response = await agentApi.messageStatus(
    threadId,
    canvasId,
    sink.requestId,
  );
  if (turnAcceptanceSinks.get(key) !== sink) return;
  if (
    response.requestId !== sink.requestId ||
    response.messageId !== sink.requestId ||
    response.threadId !== threadId
  ) {
    throw new Error(
      'Agent request reconciliation returned no matching request',
    );
  }
  if (response.received === true) {
    turnAcceptanceSinks.delete(key);
    if (response.acceptance?.requestId === sink.requestId)
      sink.accept(response.acceptance);
    else if (response.turnAccepted) sink.accept({ requestId: sink.requestId });
    else sink.receive?.();
  }
}

export type TurnSessionKey = Pick<ChatSession, 'threadId' | 'ownerCanvasId'>;

/** Only the live, scoped sink can supply a missing legacy request identity. */
export function applyTurnAcceptance(
  { ownerCanvasId, threadId }: TurnSessionKey,
  accepted: AgentTurnAcceptance,
  liveRequestId?: string,
): boolean {
  if ('threadId' in accepted && accepted.threadId !== threadId) return false;
  const requestId = accepted.requestId ?? liveRequestId;
  if (liveRequestId && liveRequestId !== requestId) return false;
  const chat = useChatStore.getState();
  const thread = chat.threadsById[threadId];
  if (
    !thread ||
    (requestId && replacedRequest(thread, requestId)) ||
    ('turnStartSeq' in accepted &&
      accepted.turnStartSeq <
        latestAcceptanceSeq(turnKey(ownerCanvasId, threadId))) ||
    (thread.serverInboxCanvasId && thread.serverInboxCanvasId !== ownerCanvasId)
  )
    return false;
  if (requestId && thread.serverInboxCanvasId === ownerCanvasId) {
    for (const record of thread.records.values()) {
      if (record.requestId !== requestId || record.placement === 'transcript')
        continue;
      chat.addMessage(threadId, { ...record, delivery: undefined });
      return true;
    }
  }
  let waiting = false;
  for (const message of thread.messages) {
    if (message.role !== 'user' || message.delivery !== 'confirming') continue;
    waiting = true;
    if (!requestId || message.requestId !== requestId) continue;
    const owner = message.receivedInboxCanvasId ?? thread.serverInboxCanvasId;
    if (owner === undefined ? !liveRequestId : owner !== ownerCanvasId)
      return false;
    chat.updateMessage(threadId, message.id, (current) => ({
      ...current,
      delivery: undefined,
      deliveryError: undefined,
      receivedInboxCanvasId: undefined,
      failedInboxCanvasId: undefined,
      sendingSince: undefined,
    }));
    return true;
  }
  // A history-first reconnect can already have a canonical user row.
  return !waiting;
}

/**
 * A turn is running or being sent for this thread: the store phase says so, or
 * a stream still holds the claim. The one answer to "is something in flight",
 * so callers do not assemble it from the pieces.
 */
export function isTurnInFlight(session: TurnSessionKey): boolean {
  const { threadId, ownerCanvasId } = session;
  return (
    selectThreadTurnPhase(useChatStore.getState(), threadId) !== 'idle' ||
    hasAgentStreamClaim(ownerCanvasId, threadId)
  );
}

/**
 * A new send has to wait its turn instead of going out directly: a turn is in
 * flight, earlier messages are queued ahead of it, or an earlier send may still
 * reach the Agent.
 */
export function mustQueueNewSend(session: TurnSessionKey): boolean {
  const { threadId, ownerCanvasId } = session;
  return (
    isTurnInFlight(session) ||
    selectThreadQueuedTurns(useChatStore.getState(), threadId).length > 0 ||
    hasUnreconciledAgentTurn(ownerCanvasId, threadId)
  );
}

// Named access to the tables above, so callers never reach into the maps.

export function getAcceptanceSink(key: string): TurnAcceptanceSink | undefined {
  return turnAcceptanceSinks.get(key);
}
export function hasAcceptanceSink(key: string): boolean {
  return turnAcceptanceSinks.has(key);
}
export function setAcceptanceSink(key: string, sink: TurnAcceptanceSink): void {
  turnAcceptanceSinks.set(key, sink);
}
export function deleteAcceptanceSink(key: string): void {
  turnAcceptanceSinks.delete(key);
}

export function getPreparingCancel(key: string): (() => void) | undefined {
  return preparingTurnCancellations.get(key);
}
export function hasPreparingCancel(key: string): boolean {
  return preparingTurnCancellations.has(key);
}
export function setPreparingCancel(key: string, cancel: () => void): void {
  preparingTurnCancellations.set(key, cancel);
}
export function deletePreparingCancel(key: string): void {
  preparingTurnCancellations.delete(key);
}

export function getActiveRequest(key: string): string | undefined {
  return activeTurnRequests.get(key);
}
export function setActiveRequest(key: string, requestId: string): void {
  activeTurnRequests.set(key, requestId);
}
export function deleteActiveRequest(key: string): void {
  activeTurnRequests.delete(key);
}

/** The highest turn-start sequence observed for the thread; 0 when none. */
export function latestAcceptanceSeq(key: string): number {
  return latestAcceptanceSeqByThread.get(key) ?? 0;
}

export function resetTurnRegistryForTests(): void {
  turnAcceptanceSinks.clear();
  preparingTurnCancellations.clear();
  activeTurnRequests.clear();
  latestAcceptanceSeqByThread.clear();
}
