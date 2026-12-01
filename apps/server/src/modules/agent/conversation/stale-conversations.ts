// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Conversations nobody can reach any more.
 *
 * A conversation is opened through the Agent Node that owns it, or — a
 * temporary chat — through a tab that remembers it. Deleting the node, or
 * closing the tab, leaves the conversation stored with no way back to it.
 * The artifact sweep (`modules/artifact/sweep`) removes such a conversation
 * once nothing has happened in it for a while, and with it whatever only it
 * was keeping in use.
 */

import { space } from '../../storage/index.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
} from '../agenetes/conversation-stores.js';
import { agenetes } from '../agenetes/drivers.js';
import { acquireAgentTurn } from '../turn-lease.js';

export interface StaleConversations {
  /** Conversations removed, or in `report` mode the ones that would be. */
  readonly removed: readonly string[];
  /**
   * Conversations without a node whose last activity cannot be told: they
   * hold no event to date them by, and are left alone.
   */
  readonly undated: number;
}

/**
 * Remove the conversations of one Space that no Agent Node owns and that have
 * seen no activity since `before`.
 *
 * A conversation with a turn in progress is left alone, whatever its age.
 * Changes it made that still wait for review go with it: nobody can open the
 * conversation to review them.
 *
 * @param ownedThreadIds The threads the Space's Agent Nodes own.
 * @param before Epoch ms; a conversation active at or after it stays.
 */
export async function removeStaleConversations(
  canvasId: string,
  ownedThreadIds: ReadonlySet<string>,
  options: {
    readonly before: number;
    readonly mode: 'report' | 'on';
    readonly signal?: AbortSignal;
  },
): Promise<StaleConversations> {
  const namespace = canvasAcpNamespace(canvasId);
  const removed: string[] = [];
  let undated = 0;
  for (const record of await conversationThreadStore.list(namespace)) {
    options.signal?.throwIfAborted();
    const threadId = record.spec.threadId;
    if (ownedThreadIds.has(threadId)) continue;

    // Every turn starts and ends with an event, so the last one dates the
    // last time the conversation was used.
    const last = await conversationEventLogStore.maxSeq(namespace, threadId);
    const tail =
      last > 0
        ? await conversationEventLogStore.readRecords(
            namespace,
            threadId,
            last - 1,
          )
        : [];
    const lastActivity = tail[tail.length - 1]?.ts;
    if (lastActivity === undefined) {
      undated += 1;
      continue;
    }
    if (lastActivity >= options.before) continue;

    // Held for as long as the removal takes, so no turn starts meanwhile.
    const release = acquireAgentTurn(threadId, namespace);
    if (!release) continue;
    try {
      if (options.mode === 'on') {
        await agenetes.close(threadId, namespace);
        const changes = space(canvasId).changes;
        for (const change of await changes.read(threadId))
          await changes.delete(threadId, change.id);
        // The record first: it is what makes the conversation exist.
        await conversationThreadStore.delete(namespace, threadId);
        await conversationEventLogStore.delete(namespace, threadId);
        await conversationTurnStore.delete(namespace, threadId);
      }
      removed.push(threadId);
    } finally {
      release();
    }
  }
  return { removed, undated };
}
