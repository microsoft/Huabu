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
 *
 * Finding and removing are two steps, so the sweep can finish everything it
 * has to read before anything is removed.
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
  /** Conversations no node owns that have seen no activity since `before`. */
  readonly threadIds: readonly string[];
  /**
   * Conversations without a node whose last activity cannot be told: they
   * hold no event to date them by, and are left alone.
   */
  readonly undated: number;
}

/**
 * When a conversation was last used, in epoch ms; `undefined` when it holds
 * no event to tell by.
 *
 * Every turn starts and ends with an event, so the last one dates the last
 * time the conversation was used.
 */
async function lastActivity(
  namespace: ReturnType<typeof canvasAcpNamespace>,
  threadId: string,
): Promise<number | undefined> {
  const last = await conversationEventLogStore.maxSeq(namespace, threadId);
  if (last <= 0) return undefined;
  const tail = await conversationEventLogStore.readRecords(
    namespace,
    threadId,
    last - 1,
  );
  return tail[tail.length - 1]?.ts;
}

/**
 * Find the conversations of one Space that no Agent Node owns and that have
 * seen no activity since `before`. Removes nothing.
 *
 * @param ownedThreadIds The threads the Space's Agent Nodes own.
 * @param before Epoch ms; a conversation active at or after it is not stale.
 */
export async function findStaleConversations(
  canvasId: string,
  ownedThreadIds: ReadonlySet<string>,
  options: { readonly before: number; readonly signal?: AbortSignal },
): Promise<StaleConversations> {
  const namespace = canvasAcpNamespace(canvasId);
  const threadIds: string[] = [];
  let undated = 0;
  for (const record of await conversationThreadStore.list(namespace)) {
    options.signal?.throwIfAborted();
    const threadId = record.spec.threadId;
    if (ownedThreadIds.has(threadId)) continue;
    const used = await lastActivity(namespace, threadId);
    if (used === undefined) {
      undated += 1;
      continue;
    }
    if (used >= options.before) continue;
    // One with a turn in progress will not be removed, so it is not stale.
    const release = acquireAgentTurn(threadId, namespace);
    if (!release) continue;
    release();
    threadIds.push(threadId);
  }
  return { threadIds, undated };
}

/**
 * Remove one conversation found stale, unless it has been used since.
 * Resolves to whether it was removed.
 *
 * A conversation with a turn in progress is left alone. Changes it made that
 * still wait for review go with it: nobody can open the conversation to
 * review them.
 */
export async function removeStaleConversation(
  canvasId: string,
  threadId: string,
  options: { readonly before: number },
): Promise<boolean> {
  const namespace = canvasAcpNamespace(canvasId);
  // Held for as long as the removal takes, so no turn starts meanwhile.
  const release = acquireAgentTurn(threadId, namespace);
  if (!release) return false;
  try {
    // A turn may have run between the finding and the lease.
    const used = await lastActivity(namespace, threadId);
    if (used === undefined || used >= options.before) return false;
    await agenetes.close(threadId, namespace);
    const changes = space(canvasId).changes;
    for (const change of await changes.read(threadId))
      await changes.delete(threadId, change.id);
    // The record first: it is what makes the conversation exist.
    await conversationThreadStore.delete(namespace, threadId);
    await conversationEventLogStore.delete(namespace, threadId);
    await conversationTurnStore.delete(namespace, threadId);
    return true;
  } finally {
    release();
  }
}
