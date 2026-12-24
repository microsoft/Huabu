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

import { conversationStamp } from './artifact-mentions.js';
import { space } from '../../storage/index.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../../workspace.js';
import {
  DamagedEventLogError,
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
  readEventRecordsStrict,
} from '../agenetes/conversation-stores.js';
import { agenetes } from '../agenetes/drivers.js';
import { isSpaceRouterThread } from '../space-assistant/router-thread-id.js';
import { acquireAgentTurn } from '../turn-lease.js';

export interface StaleConversations {
  /**
   * Conversations no node owns that have seen no activity since `before`,
   * each with its {@link conversationStamp} when it was found.
   */
  readonly threads: ReadonlyMap<string, string>;
  /**
   * Conversations without a node whose last activity cannot be told: they
   * hold no event to date them by, and are left alone.
   */
  readonly undated: number;
}

/** Told of each conversation whose event log is damaged. */
type OnDamaged = (threadId: string, damage: DamagedEventLogError) => void;

/**
 * When a conversation was last used, in epoch ms; `undefined` when it holds
 * no event to tell by.
 *
 * @throws DamagedEventLogError when the event log has a damaged line.
 *
 * Every turn starts and ends with an event, so the last one dates the last
 * time the conversation was used.
 */
async function lastActivity(
  namespace: ReturnType<typeof canvasAcpNamespace>,
  threadId: string,
): Promise<number | undefined> {
  // Read strictly: a damaged log must not make a conversation look older.
  const records = await readEventRecordsStrict(namespace, threadId);
  return records[records.length - 1]?.ts;
}

/**
 * Find the conversations of one Space that no Agent Node owns and that have
 * seen no activity since `before`. Removes nothing.
 *
 * @param ownedThreadIds The threads the Space's Agent Nodes own.
 * @param before Epoch ms; a conversation active at or after it is not stale.
 * A conversation whose event log is damaged is not stale, and is not counted
 * as undated: `onDamaged` hears of it instead.
 */
export async function findStaleConversations(
  canvasId: string,
  ownedThreadIds: ReadonlySet<string>,
  options: {
    readonly before: number;
    readonly signal?: AbortSignal;
    readonly onDamaged?: OnDamaged;
  },
): Promise<StaleConversations> {
  const namespace = canvasAcpNamespace(canvasId);
  const threads = new Map<string, string>();
  let undated = 0;
  for (const record of await conversationThreadStore.list(namespace)) {
    options.signal?.throwIfAborted();
    const threadId = record.spec.threadId;
    if (ownedThreadIds.has(threadId)) continue;
    // No node owns a router's conversation, and no turn lease guards it: the
    // router pool opens, replaces and closes it, so removing it here could
    // cut a session the pool is starting or using.
    if (isSpaceRouterThread(threadId)) continue;
    // Before the date: whatever happens after is then seen as a change.
    const stamp = await conversationStamp(namespace, threadId);
    let used: number | undefined;
    try {
      used = await lastActivity(namespace, threadId);
    } catch (error) {
      if (!(error instanceof DamagedEventLogError)) throw error;
      // When it ended cannot be told: taken to be alive, and not stale.
      options.onDamaged?.(threadId, error);
      continue;
    }
    if (used === undefined) {
      undated += 1;
      continue;
    }
    if (used >= options.before) continue;
    // An active turn or admission prevents removal, so it is not stale.
    const release = acquireAgentTurn(threadId, namespace, {
      excludeControls: true,
    });
    if (!release) continue;
    release();
    threads.set(threadId, stamp);
  }
  return { threads, undated };
}

/**
 * Remove one conversation found stale, unless it has been used or taken up
 * by a node since. Both are looked at again once the conversation is held
 * against a new turn. Resolves to whether it was removed.
 *
 * A conversation with a turn in progress is left alone. Changes it made that
 * still wait for review go with it: nobody can open the conversation to
 * review them.
 */
export async function removeStaleConversation(
  canvasId: string,
  threadId: string,
  options: {
    readonly before: number;
    /** Whether no node or executable input retains the conversation now. */
    readonly stillUnowned: () => Promise<boolean>;
  },
): Promise<boolean> {
  // The Workspace stays the one the sweep read until the removal is done: a
  // copy of it elsewhere keeps these ids and must not lose anything here.
  const lease = acquireWorkspaceOperationLease();
  const namespace = canvasAcpNamespace(canvasId);
  // Exclude turns and admission until retention is rechecked and removal ends.
  const release = acquireAgentTurn(threadId, namespace, {
    excludeControls: true,
  });
  if (!release) {
    lease.release();
    return false;
  }
  try {
    // A turn may have run, or a node may have taken the conversation up,
    // between the finding and the lease.
    const used = await lastActivity(namespace, threadId).catch((error) => {
      // Damaged since it was found: when it ended cannot be told.
      if (error instanceof DamagedEventLogError) return undefined;
      throw error;
    });
    if (used === undefined || used >= options.before) return false;
    if (!(await options.stillUnowned())) return false;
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
    lease.release();
  }
}
