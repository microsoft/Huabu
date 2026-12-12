// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { requireThreadDeviceAccess } from './thread-device.js';
import { beginTurnSteer } from './turn-host-events.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { agenetes } from '../agenetes/index.js';

import type { AcpSteerResponse } from '@huabu/shared';

/** The agent may have taken the message, but did not confirm it. */
export class SteerUnconfirmedError extends Error {
  constructor(
    readonly threadId: string,
    cause?: unknown,
  ) {
    super('The agent did not confirm the steered message');
    this.name = 'SteerUnconfirmedError';
    this.cause = cause;
  }
}

/**
 * Deliver a user message into the turn running on a thread.
 *
 * `injected` means the agent took the message into the running turn, and the
 * message is recorded in that turn's stream at the point it was sent. Any
 * other outcome means nothing was sent: the agent cannot take input mid-turn
 * (`unsupported`, including a thread with no external session) or no turn is
 * running (`not_running`). The caller then queues or sends a new turn.
 *
 * Shared by the steer route and the Space Assistant's delivery, which are the
 * two ways a message reaches a running turn.
 */
export async function steerThread(options: {
  canvasId: string | undefined;
  threadId: string;
  text: string;
  /**
   * Called after the caller is authorized and a turn can be joined, just before
   * the message is sent: the last point at which nothing has been sent.
   */
  beforeSend?: () => Promise<void>;
  onRecordedAfterClose?: () => void;
}): Promise<AcpSteerResponse['outcome']> {
  const { canvasId, threadId, text } = options;
  // A device is private to its owner: so is a running turn on it.
  await requireThreadDeviceAccess(canvasId, threadId);
  const namespace = canvasId ? canvasAcpNamespace(canvasId) : undefined;
  const handle = agenetes.get(threadId, namespace);
  if (!handle) return 'unsupported';
  // Bound to the turn running now: it waits for this acknowledgement before
  // it closes, so an accepted message is recorded in it and in no other.
  const lease = beginTurnSteer(namespace, threadId);
  if (!lease) return 'not_running';
  try {
    await options.beforeSend?.();
    const ack = await handle.control({
      type: 'steer',
      data: { blocks: [{ type: 'text', text }] },
    });
    if (!ack.ok) {
      if (ack.code === 'unsupported') return 'unsupported';
      // These mean the message was never handed to the agent. Any other
      // failure (a transport error or timeout) may have come after the
      // agent took it, so it is not reported as "nothing to join": the caller
      // would interrupt and send the message again.
      if (
        ack.code === 'not_running' ||
        ack.code === 'not_found' ||
        ack.code === 'session_suspended'
      )
        return 'not_running';
      throw new SteerUnconfirmedError(threadId, ack.error);
    }
    // The turn's driver drains this into the stream ahead of its next event.
    if (!lease.record({ type: 'user_steer', data: { content: text } }))
      options.onRecordedAfterClose?.();
    return 'injected';
  } finally {
    lease.release();
  }
}
