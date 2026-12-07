// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createId } from '@huabu/shared';

import { ApiError } from '@/api/_client';
import {
  selectThreadQueuedTurns,
  selectThreadSettings,
  useChatStore,
} from '@/store/chatStore';
import {
  resolveConversationPreparation,
  useConversationPreparationStore,
} from '@/store/conversationPreparation';

import { subscribeAgentStreamRelease } from './agentStreamCoordinator';
import {
  hasAcceptanceSink,
  isTurnInFlight,
  turnKey,
} from './agentTurnRegistry';
import { endSteering, isSteering } from './agentTurnSteer';

import type {
  AgentTurnCallbacks,
  AgentTurnResult,
  PreparedAgentTurn,
} from './agentTurnController';
import type { ChatSession } from '@/hooks/useChatSession';

/**
 * Sends the queue's head. The controller registers it at load; keeping it out of
 * this module's imports avoids a cycle with the controller that calls the queue.
 */
type QueueTurnRunner = (
  prepared: PreparedAgentTurn,
  callbacks: AgentTurnCallbacks,
) => Promise<AgentTurnResult>;
let runTurn: QueueTurnRunner = () =>
  Promise.reject(new Error('The Agent turn queue has no turn runner'));

export function setQueueTurnRunner(runner: QueueTurnRunner): void {
  runTurn = runner;
}

const drainingQueues = new Set<string>();
const queueHolds = new Map<string, Set<symbol>>();
const queueHoldListeners = new Set<() => void>();
const QUEUE_RECHECK_MS = 1000;
const THREAD_BUSY_RETRY_MS = 2000;

/**
 * The turn is known to have ended badly (agent error, rejection, interruption).
 * A lost connection, an unanswered send or a still-busy thread is not a
 * failure: the turn may be fine, so the queue waits instead.
 */
export function agentTurnFailed(result: AgentTurnResult): boolean {
  if (result.status === 'busy' || isThreadBusyError(result.error)) return false;
  // No answer either way, a 5xx included: its delivery is being confirmed, and
  // a pause here would outlast a confirmation that it arrived.
  if (result.status === 'unknown' && !result.accepted) return false;
  if (result.completedNormally === false) return true;
  return !!result.error && !result.connectionLost;
}

/** Keep the rest of the queue back once a turn is known to have failed. */
export function pauseAgentTurnQueueAfterFailure(threadId: string): void {
  // The turn ended because a steer interrupted it, not because it failed.
  if (isSteering(threadId)) return;
  const chat = useChatStore.getState();
  if (selectThreadQueuedTurns(chat, threadId).length) {
    chat.setQueuePaused(threadId, true);
  }
}

export function isThreadBusyError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'thread_busy';
}

/**
 * Keep queued turns from being sent while the composer's surface is not ready
 * (history reloading, settings being saved). Releasing the hold sends them.
 */
export function holdAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): () => void {
  const { threadId } = session;
  const token = Symbol('queue-hold');
  const holds = queueHolds.get(threadId) ?? new Set<symbol>();
  holds.add(token);
  queueHolds.set(threadId, holds);
  return () => {
    if (!holds.delete(token)) return;
    if (holds.size === 0 && queueHolds.get(threadId) === holds) {
      queueHolds.delete(threadId);
    }
    for (const listener of queueHoldListeners) listener();
    settleAgentTurnQueue(session);
  };
}

/** Resolves on the next state change that may let the queue advance. */
export function waitForQueueChange(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): Promise<void> {
  return new Promise((resolve) => {
    const cleanups: Array<() => void> = [];
    const done = () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
      resolve();
    };
    // Acceptance reconciliation has no change signal; the timer covers it.
    const timer = setTimeout(done, QUEUE_RECHECK_MS);
    cleanups.push(
      () => clearTimeout(timer),
      useChatStore.subscribe(done),
      useConversationPreparationStore.subscribe(done),
      subscribeAgentStreamRelease(
        session.ownerCanvasId,
        session.threadId,
        done,
      ),
    );
    queueHoldListeners.add(done);
    cleanups.push(() => queueHoldListeners.delete(done));
  });
}

/**
 * Called after the stream claim and preparation lease have been released.
 * Queued turns are sent as soon as the thread is idle. A turn known to have
 * failed has already paused the queue by then, as has an explicit Stop.
 */
export function settleAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): void {
  const chat = useChatStore.getState();
  if (!selectThreadQueuedTurns(chat, session.threadId).length) return;
  void drainAgentTurnQueue(session);
}

export function resumeAgentTurnQueue(session: ChatSession): void {
  useChatStore.getState().setQueuePaused(session.threadId, false);
  void drainAgentTurnQueue(session);
}

async function drainAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): Promise<void> {
  const { threadId, ownerCanvasId } = session;
  const key = turnKey(ownerCanvasId, threadId);
  if (drainingQueues.has(key)) return;
  drainingQueues.add(key);
  try {
    while (true) {
      const chat = useChatStore.getState();
      const thread = chat.threadsById[threadId];
      const next = thread?.queuedTurns[0];
      if (!next || thread.queuePaused) return;
      if (next.status !== 'pending') {
        // Left mid-send by a failure of the queue itself; whether it went is
        // not known, so it is never resent automatically.
        chat.setQueuePaused(threadId, true);
        return;
      }
      if (
        sendNotReady(next.prepared.session) ||
        // A turn is in progress, including a direct send waiting to go first.
        isTurnInFlight(session) ||
        hasAcceptanceSink(key)
      ) {
        // Not ready yet: wait rather than making the user resume by hand.
        await waitForQueueChange(session);
        continue;
      }
      chat.setQueuedTurnStatus(threadId, next.id, 'sending');
      if (next.steer) endSteering(threadId);
      const reject = () => {
        const current = useChatStore.getState();
        current.setQueuedTurnStatus(threadId, next.id, 'pending');
        current.setQueuePaused(threadId, true);
      };
      try {
        const prepared = next.settingsPending
          ? {
              ...next.prepared,
              settings: selectThreadSettings(useChatStore.getState(), threadId),
            }
          : next.prepared;
        const result = await runTurn(prepared, {
          queuedTurnId: next.id,
          onAccepted: () =>
            useChatStore.getState().removeQueuedTurn(threadId, next.id),
          onAcceptanceRejected: reject,
        });
        if (!result.accepted) {
          if (result.status === 'busy' || isThreadBusyError(result.error)) {
            // A turn is still running, here or on the server. Try again once
            // it ends.
            useChatStore
              .getState()
              .setQueuedTurnStatus(threadId, next.id, 'pending');
            // A fixed delay: unrelated store updates must not shorten it.
            await new Promise((resolve) =>
              setTimeout(resolve, THREAD_BUSY_RETRY_MS),
            );
            continue;
          }
          if (result.status === 'unknown') {
            // Sent, and now in the conversation while its delivery is
            // confirmed like any other send. The queue waits for the answer.
            useChatStore.getState().removeQueuedTurn(threadId, next.id);
            continue;
          }
          if (!result.completedNormally) {
            reject();
            return;
          }
          // Older transports can complete without an acceptance envelope.
          useChatStore.getState().removeQueuedTurn(threadId, next.id);
        }
        if (result.status === 'stopped') {
          // A steer interrupted this turn on purpose; the queue carries on.
          if (isSteering(threadId)) continue;
          useChatStore.getState().setQueuePaused(threadId, true);
          return;
        }
      } catch (error) {
        reject();
        console.error('Failed to send queued Agent turn', error);
        useChatStore.getState().addMessage(threadId, {
          id: createId('status'),
          role: 'status',
          status: 'error',
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }
  } catch (error) {
    useChatStore.getState().setQueuePaused(threadId, true);
    console.error('Failed to advance Agent queue', error);
    useChatStore.getState().addMessage(threadId, {
      id: createId('status'),
      role: 'status',
      status: 'error',
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    drainingQueues.delete(key);
  }
}

export function sendNotReady(session: ChatSession): boolean {
  return (
    queueHolds.has(session.threadId) ||
    !!useChatStore.getState().threadsById[session.threadId]?.historyError ||
    resolveConversationPreparation(session).pending
  );
}

export function resetQueueStateForTests(): void {
  queueHolds.clear();
}
