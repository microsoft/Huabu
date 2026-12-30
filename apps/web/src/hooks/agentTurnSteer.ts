// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { PreparedAgentTurn } from './agentTurnController';

/**
 * Threads whose running turn is being interrupted to make room for a steer.
 * Unlike an explicit Stop, this interruption keeps the queue running: the
 * steer is its head and goes out the moment the thread is free.
 */
const steeringThreads = new Set<string>();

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

/** Queued messages whose steer is being decided, so a second click is a no-op. */
const steerAttempts = new Map<
  string,
  { scope: string; controller: AbortController; replied?: boolean }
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
export function markSteerReplied(turnId: string): void {
  const attempt = steerAttempts.get(turnId);
  if (attempt) attempt.replied = true;
}
export function hasPendingSteer(turnId: string, scope: string): boolean {
  const attempt = steerAttempts.get(turnId);
  return (
    attempt?.scope === scope &&
    !attempt.replied &&
    !attempt.controller.signal.aborted
  );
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
