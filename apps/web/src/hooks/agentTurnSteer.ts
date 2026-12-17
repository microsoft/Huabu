// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { PreparedAgentTurn } from './agentTurnController';

/**
 * Threads whose running turn is being interrupted to make room for a steer.
 * Unlike an explicit Stop, this interruption keeps the queue running: the
 * steer is its head and goes out the moment the thread is free.
 */
const steeringThreads = new Set<string>();

/**
 * A steered message reaches the screen from two places: the steer response and
 * the stream's `user_steer` echo, in either order. Whichever comes first shows
 * it and records that here, so the other skips it. They are kept past the end
 * of the turn, because the response may still be on its way when the stream
 * has finished, and cleared when the next turn starts.
 */
const shownByResponse = new Map<string, string[]>();
const shownByStream = new Map<string, string[]>();

/** The running turn is being interrupted so a steer can go next. */
export function beginSteering(threadId: string): void {
  steeringThreads.add(threadId);
}
export function endSteering(threadId: string): void {
  steeringThreads.delete(threadId);
}
export function isSteering(threadId: string): boolean {
  return steeringThreads.has(threadId);
}

/** Remove `content` from the thread's list; true when it was there. */
function take(
  lists: Map<string, string[]>,
  threadId: string,
  content: string,
): boolean {
  const list = lists.get(threadId);
  const index = list?.indexOf(content) ?? -1;
  if (!list || index < 0) return false;
  list.splice(index, 1);
  return true;
}

function add(
  lists: Map<string, string[]>,
  threadId: string,
  content: string,
): void {
  lists.set(threadId, [...(lists.get(threadId) ?? []), content]);
}

/** The steer response has a steered message: true when it must be shown. */
export function claimSteerFromResponse(
  threadId: string,
  content: string,
): boolean {
  if (take(shownByStream, threadId, content)) return false;
  add(shownByResponse, threadId, content);
  return true;
}

/** The stream echoed a steered message: true when it must be shown. */
export function claimSteerFromStream(
  threadId: string,
  content: string,
): boolean {
  if (take(shownByResponse, threadId, content)) return false;
  add(shownByStream, threadId, content);
  return true;
}

/**
 * True, and forgotten, when the stream has already echoed `content`: the
 * agent took a steer whose response never came back.
 */
export function streamShowedSteer(threadId: string, content: string): boolean {
  return take(shownByStream, threadId, content);
}

/**
 * Rows hydrated from history were removed while rebuilding the active turn, so
 * a response that displayed them no longer has anything on screen: the replay
 * must be allowed to show them again.
 */
export function forgetSteersShownByResponse(
  threadId: string,
  contents: readonly string[],
): void {
  for (const content of contents) take(shownByResponse, threadId, content);
}

/** A new turn is starting: nothing an earlier one showed can be echoed. */
export function clearSteerEchoes(threadId: string): void {
  shownByResponse.delete(threadId);
  shownByStream.delete(threadId);
}

/** Queued messages whose steer is being decided, so a second click is a no-op. */
const steerAttempts = new Map<
  string,
  { scope: string; controller: AbortController }
>();

/** A cancellable attempt; absent while one for this message is already running. */
export function beginSteerAttempt(
  turnId: string,
  scope: string,
): AbortSignal | undefined {
  if (steerAttempts.has(turnId)) return;
  const controller = new AbortController();
  steerAttempts.set(turnId, { scope, controller });
  return controller.signal;
}
export function cancelSteerAttempts(scope: string): string[] {
  const cancelled: string[] = [];
  for (const [turnId, attempt] of steerAttempts) {
    if (attempt.scope !== scope) continue;
    attempt.controller.abort();
    cancelled.push(turnId);
  }
  return cancelled;
}
export function endSteerAttempt(turnId: string): void {
  steerAttempts.delete(turnId);
}

/**
 * Steers that asked for an interrupting Stop while another Stop was already in
 * flight, by thread. They wait on that Stop's outcome: if it fails they go back
 * to ordinary queued messages like the one the Stop was issued for.
 */
const steersAwaitingStop = new Map<string, Set<string>>();
export function awaitStopForSteer(threadId: string, turnId: string): void {
  const turns = steersAwaitingStop.get(threadId) ?? new Set<string>();
  turns.add(turnId);
  steersAwaitingStop.set(threadId, turns);
}
/** The in-flight Stop settled: the steers that joined it, no longer waiting. */
export function takeSteersAwaitingStop(threadId: string): string[] {
  const turns = [...(steersAwaitingStop.get(threadId) ?? [])];
  steersAwaitingStop.delete(threadId);
  return turns;
}

export function resetSteerStateForTests(): void {
  steersAwaitingStop.clear();
  steerAttempts.clear();
  steeringThreads.clear();
  shownByResponse.clear();
  shownByStream.clear();
}

/**
 * Whether a turn is plain text the agent can take mid-turn as it is. Context
 * the user attached or selected would be lost on that path, so those turns
 * interrupt the running one instead.
 */
export function isPlainSteerTurn(prepared: PreparedAgentTurn): boolean {
  return (
    prepared.agentBinding.kind === 'external' &&
    prepared.inputKind === 'text' &&
    !!prepared.content.trim() &&
    !prepared.quotedComments?.length &&
    !prepared.attachments?.length &&
    !prepared.invokedSkills?.length &&
    !prepared.inkResources?.length &&
    prepared.sources.canvasContext.selectedNodes.length === 0
  );
}
