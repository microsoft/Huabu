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
 * it and records that here, so the other skips it. Cleared when the turn ends.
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

/** The turn ended: nothing it showed can be echoed any more. */
export function clearSteerEchoes(threadId: string): void {
  shownByResponse.delete(threadId);
  shownByStream.delete(threadId);
}

export function resetSteerStateForTests(): void {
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
