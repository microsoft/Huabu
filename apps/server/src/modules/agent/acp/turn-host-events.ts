// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { AgentStreamEvent } from '@huabu/shared';

type HostEvent = Exclude<AgentStreamEvent, { type: 'meta' | 'end' }>;

const activeTurns = new Map<string, HostEvent[]>();

function turnKey(canvasId: string | undefined, threadId: string): string {
  return JSON.stringify([canvasId ?? '', threadId]);
}

/**
 * Register the running turn's host-event buffer, which the driver drains into
 * the stream ahead of its next event. Returns the unregister callback; the
 * turn's own `finally` calls it so a settled turn accepts nothing more.
 */
export function registerTurnHostEvents(
  canvasId: string | undefined,
  threadId: string,
  buffer: HostEvent[],
): () => void {
  const key = turnKey(canvasId, threadId);
  activeTurns.set(key, buffer);
  return () => {
    if (activeTurns.get(key) === buffer) activeTurns.delete(key);
  };
}

/**
 * Append a host event to the turn running on this thread. False when no turn
 * is running, in which case nothing was recorded.
 */
export function pushTurnHostEvent(
  canvasId: string | undefined,
  threadId: string,
  event: HostEvent,
): boolean {
  const buffer = activeTurns.get(turnKey(canvasId, threadId));
  if (!buffer) return false;
  buffer.push(event);
  return true;
}
