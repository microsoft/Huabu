// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { AgentStreamEvent } from '@huabu/shared';

type HostEvent = Exclude<AgentStreamEvent, { type: 'meta' | 'end' }>;

/**
 * How long a closing turn waits for a steer still being acknowledged. An agent
 * may take a while to answer while it finishes a tool call; a bound is still
 * needed so a stuck acknowledgement cannot hold the turn open.
 */
export const STEER_SETTLE_MS = 15_000;

interface TurnEntry {
  buffer: HostEvent[];
  /** Steers sent to the agent whose acknowledgement has not come back. */
  pending: Set<Promise<void>>;
  /** The turn is closing: no new steer may join it. */
  closing: boolean;
  /** The turn has taken its last host events: a late record is lost. */
  sealed: boolean;
}

const activeTurns = new Map<string, TurnEntry>();

function turnKey(canvasId: string | undefined, threadId: string): string {
  return JSON.stringify([canvasId ?? '', threadId]);
}

export interface TurnHostEvents {
  /** The turn is over; it accepts nothing more. */
  stop(): void;
  /**
   * Before the turn's terminal event: refuse new steers and wait (bounded) for
   * those already sent, so every steer the agent accepted is recorded in this
   * turn before it closes.
   */
  settleSteers(): Promise<void>;
}

/**
 * Register the running turn's host-event buffer, which the driver drains into
 * the stream ahead of its next event.
 */
export function registerTurnHostEvents(
  canvasId: string | undefined,
  threadId: string,
  buffer: HostEvent[],
): TurnHostEvents {
  const key = turnKey(canvasId, threadId);
  const entry: TurnEntry = {
    buffer,
    pending: new Set(),
    closing: false,
    sealed: false,
  };
  activeTurns.set(key, entry);
  return {
    stop() {
      entry.closing = true;
      entry.sealed = true;
      if (activeTurns.get(key) === entry) activeTurns.delete(key);
    },
    async settleSteers() {
      entry.closing = true;
      if (entry.pending.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...entry.pending]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, STEER_SETTLE_MS);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      entry.sealed = true;
    },
  };
}

/** A steer in flight, bound to the turn it started in. */
export interface SteerLease {
  /** Record the accepted message in that turn; false when it already closed. */
  record(event: HostEvent): boolean;
  /** The acknowledgement is back (or failed); the turn need not wait more. */
  release(): void;
}

/**
 * Begin a steer into the turn running on this thread. Null when none is
 * running, or when it is closing, in which case nothing may be sent. The turn
 * waits for the lease before it closes, so a message the agent accepted cannot
 * be lost to a turn that finished meanwhile, nor land in the next one.
 */
export function beginTurnSteer(
  canvasId: string | undefined,
  threadId: string,
): SteerLease | null {
  const entry = activeTurns.get(turnKey(canvasId, threadId));
  if (!entry || entry.closing) return null;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  entry.pending.add(pending);
  return {
    record(event) {
      if (entry.sealed) return false;
      entry.buffer.push(event);
      return true;
    },
    release() {
      entry.pending.delete(pending);
      release();
    },
  };
}
