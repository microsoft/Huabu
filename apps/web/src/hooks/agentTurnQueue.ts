// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createId } from '@huabu/shared';

import { ApiError } from '@/api/_client';
import { agentInboxApi } from '@/api/agentInbox';
import { i18n } from '@/i18n';
import { canRetryQueuedTurn, queueBlocker } from '@/store/chatDelivery';
import { replacedRequest } from '@/store/chatRecords';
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
import { hasServerInbox, refreshServerInbox } from './serverInbox';

import type {
  AgentTurnCallbacks,
  AgentTurnResult,
  PreparedAgentTurn,
} from './agentTurnController';
import type { ChatSession } from '@/hooks/useChatSession';
import type { ChatMessage } from '@/store/chatTypes';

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
let submitTurn:
  | ((prepared: PreparedAgentTurn, id: string) => Promise<void>)
  | undefined;

export function setQueueSubmitter(
  submit: (prepared: PreparedAgentTurn, id: string) => Promise<void>,
): void {
  submitTurn = submit;
}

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

/**
 * The running turn is being interrupted for a steer that is still queued. The
 * flag belongs to that queued message: once none is left (it was removed
 * before the Stop settled) the flag is stale and is dropped, so it cannot hide
 * a later failure.
 */
function steeringApplies(threadId: string): boolean {
  if (!isSteering(threadId)) return false;
  if (
    selectThreadQueuedTurns(useChatStore.getState(), threadId).some(
      (turn) => turn.steer,
    )
  )
    return true;
  endSteering(threadId);
  return false;
}

/**
 * Threads where the user pressed Stop. That Stop paused the queue itself, so a
 * turn that ends as stopped must not pause it a second time: a message sent
 * while the Stop settled may have released it on purpose.
 */
const explicitStops = new Set<string>();
export function noteExplicitStop(threadId: string): void {
  explicitStops.add(threadId);
}
export function forgetExplicitStop(threadId: string): void {
  explicitStops.delete(threadId);
}

/** Keep the rest of the queue back once a turn is known to have failed. */
export function pauseAgentTurnQueueAfterFailure(threadId: string): void {
  // The turn ended because a steer interrupted it, not because it failed.
  if (steeringApplies(threadId)) return;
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
  if (hasServerInbox(session)) {
    const chat = useChatStore.getState();
    if (
      queueBlocker(
        selectThreadQueuedTurns(chat, session.threadId),
        session.ownerCanvasId,
      )
    )
      return;
    chat.setQueuePaused(
      session.threadId,
      chat.threadsById[session.threadId]?.queuePaused ?? false,
    );
    const control =
      useChatStore.getState().threadsById[session.threadId]?.queueControlToken;
    void agentInboxApi
      .control(session.ownerCanvasId, session.threadId, 'resume')
      .then(
        () => {
          if (
            useChatStore.getState().threadsById[session.threadId]
              ?.queueControlToken !== control
          )
            return;
          useChatStore.getState().setQueuePaused(session.threadId, false);
          settleAgentTurnQueue(session);
        },
        (error: unknown) => reportQueueError(session.threadId, error),
      );
    return;
  }
  useChatStore.getState().setQueuePaused(session.threadId, false);
  void drainAgentTurnQueue(session);
}

// Cover the interval before enqueueTurn installs the replacement handoff,
// including a DELETE that committed but whose response hasn't arrived yet.
const retryReservations = new Set<string>();

type TranscriptRetry = {
  message: Extract<ChatMessage, { role: 'user' }>;
  send: () => Promise<void>;
};

export async function retryAgentTurn(
  session: ChatSession,
  target: { queuedId: string } | TranscriptRetry,
): Promise<void> {
  if (
    'message' in target &&
    target.message.failedInboxCanvasId &&
    target.message.failedInboxCanvasId !== session.ownerCanvasId
  )
    return;
  const id = 'queuedId' in target ? target.queuedId : target.message.requestId;
  const thread = useChatStore.getState().threadsById[session.threadId];
  if (thread && id && replacedRequest(thread, id)) return;
  if (!id) {
    if ('send' in target) await target.send();
    return;
  }
  const key = `${turnKey(session.ownerCanvasId, session.threadId)}\0${id}`;
  if (retryReservations.has(key)) return;
  retryReservations.add(key);
  try {
    if (
      'message' in target &&
      target.message.historyTurnId &&
      target.message.delivery === 'undelivered' &&
      hasServerInbox(session)
    ) {
      await reconcileHistoryRetry(session, id, target);
    } else if ('queuedId' in target || target.message.failedInboxCanvasId) {
      await replaceQueuedTurn(session, id);
    } else await target.send();
  } finally {
    retryReservations.delete(key);
  }
}

/** Only a confirmed absence permits a history retry outside the Inbox. */
async function reconcileHistoryRetry(
  session: ChatSession,
  requestId: string,
  target: TranscriptRetry,
): Promise<void> {
  const { threadId, ownerCanvasId } = session;
  const before = useChatStore.getState().threadsById[threadId];
  if (!before || before.isStopping) return;
  if (replacedRequest(before, requestId)) return;
  if (
    before.serverInboxCanvasId &&
    before.serverInboxCanvasId !== ownerCanvasId
  )
    return;
  // History may be newer than the last poll. The UI projection also omits
  // active requests, so only the full response can prove absence.
  const snapshot = await refreshServerInbox(session, true);
  const current = useChatStore.getState().threadsById[threadId];
  if (
    !snapshot ||
    current?.serverInboxCanvasId !== ownerCanvasId ||
    current.serverInboxPollRevision !== snapshot.revision ||
    current.isStopping
  )
    throw new Error(i18n.t('chat.historyRefreshFailed'));
  if (replacedRequest(current, requestId)) return;
  const message = snapshot.messages.find((item) => item.id === requestId);
  if (!message) {
    if (target.message.failedInboxCanvasId) {
      // Remove may have committed before a failed refresh. Check the live row.
      const row = current.messages.find(
        (item) => item.id === target.message.id,
      );
      if (
        row?.role !== 'user' ||
        row.requestId !== requestId ||
        row.delivery !== 'undelivered' ||
        row.failedInboxCanvasId
      )
        throw new Error(i18n.t('chat.historyRefreshFailed'));
    }
    return target.send();
  }
  if (
    message.threadId !== threadId ||
    !current.queuedTurns.some(
      (turn) =>
        turn.id === requestId && turn.serverOwned && canRetryQueuedTurn(turn),
    )
  )
    throw new Error(message.error || i18n.t('chat.historyRefreshFailed'));
  await replaceQueuedTurn(session, requestId);
}

async function replaceQueuedTurn(
  session: ChatSession,
  id: string,
): Promise<void> {
  const { threadId, ownerCanvasId } = session;
  const chat = useChatStore.getState();
  const thread = chat.threadsById[threadId];
  const turn = thread?.queuedTurns.find((item) => item.id === id);
  if (
    !turn ||
    !canRetryQueuedTurn(turn) ||
    thread.isStopping ||
    turn.prepared.session.ownerCanvasId !== ownerCanvasId
  )
    return;
  if (!hasServerInbox(session)) {
    resumeAgentTurnQueue(session);
    return;
  }
  if (turn.serverOwned) {
    // Only one successful removal can authorize replacing a failed request.
    // An uncertain delivery is never eligible for this operation.
    const removed = await agentInboxApi.remove(ownerCanvasId, threadId, id);
    const current = useChatStore.getState().threadsById[threadId];
    if (current?.serverInboxCanvasId !== ownerCanvasId) return;
    const interrupted =
      current.queueControlToken !== thread.queueControlToken ||
      current.isStopping;
    if (!interrupted) chat.setQueuePaused(threadId, false);
    const control =
      useChatStore.getState().threadsById[threadId].queueControlToken;
    chat.enqueueTurn(
      threadId,
      {
        id: createId('queued-turn'),
        prepared: turn.prepared,
        status: 'pending',
        ...(!interrupted && control
          ? { retryResume: { control, revision: removed.revision } }
          : {}),
        ...(interrupted ? { inboxError: turn.inboxError } : {}),
      },
      { retryOf: id },
    );
    if (interrupted) return;
  } else {
    // Admission itself failed: keep its identity in case the receipt was lost.
    chat.setQueuedTurnStatus(threadId, id, 'pending');
    chat.setQueuePaused(threadId, false);
  }
  settleAgentTurnQueue(session);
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
      if (hasServerInbox(session) && submitTurn) {
        const next = thread?.queuedTurns.find(
          (turn) =>
            !turn.serverOwned && turn.status === 'pending' && !turn.inboxError,
        );
        if (!next) return;
        if (
          sendNotReady(next.prepared.session) ||
          thread.isPreparing ||
          hasAcceptanceSink(key)
        ) {
          await waitForQueueChange(session);
          continue;
        }
        const prepared = next.settingsPending
          ? { ...next.prepared, settings: selectThreadSettings(chat, threadId) }
          : next.prepared;
        await submitTurn(prepared, next.id);
        continue;
      }
      const next = thread?.queuedTurns[0];
      if (!next || thread.queuePaused || next.steerAmbiguous) return;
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
      const reject = (error?: string) => {
        const current = useChatStore.getState();
        current.setQueuedTurnStatus(threadId, next.id, 'pending', error);
        // A steer that failed to go out is an ordinary queued row again, so
        // it can be removed or resumed instead of reading "Sending…".
        current.clearQueuedTurnSteer(threadId, next.id);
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
            if (result.status === 'stopped' && steeringApplies(threadId)) {
              // A steer cancelled this message while it was being prepared:
              // it was never sent, so it goes back to waiting behind the steer.
              const current = useChatStore.getState();
              current.setMessages(
                threadId,
                (current.threadsById[threadId]?.messages ?? []).filter(
                  (message) =>
                    !(
                      message.role === 'user' &&
                      message.queuedTurnId === next.id
                    ),
                ),
              );
              current.setQueuedTurnStatus(threadId, next.id, 'pending');
              continue;
            }
            reject(result.error?.message);
            return;
          }
          // Older transports can complete without an acceptance envelope.
          useChatStore.getState().removeQueuedTurn(threadId, next.id);
        }
        if (result.status === 'stopped') {
          // A steer interrupted this turn on purpose; the queue carries on.
          if (steeringApplies(threadId)) continue;
          // The user's Stop paused the queue when it was pressed; whatever
          // they did since stands, so look at the queue again as it is.
          if (explicitStops.delete(threadId)) continue;
          useChatStore.getState().setQueuePaused(threadId, true);
          return;
        }
      } catch (error) {
        reject(error instanceof Error ? error.message : String(error));
        console.error('Failed to send queued Agent turn', error);
        return;
      }
    }
  } catch (error) {
    useChatStore.getState().setQueuePaused(threadId, true);
    console.error('Failed to advance Agent queue', error);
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

function reportQueueError(threadId: string, error: unknown): void {
  console.error('Server Inbox operation failed', error);
  useChatStore.getState().addMessage(threadId, {
    id: createId('status'),
    role: 'status',
    status: 'error',
    detail: error instanceof Error ? error.message : String(error),
  });
}

export function resetQueueStateForTests(): void {
  explicitStops.clear();
  queueHolds.clear();
}
