// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { presenceSpaceKey } from '../canvas/presence-space-key.js';

import type { HistoryChange, HistoryPosition } from '@huabu/shared';

type Listener = (change: HistoryChange) => void;
type PendingRead = { threadId: string; changed: boolean };
const feeds = new Map<
  string,
  HistoryPosition & {
    listeners: Set<Listener>;
    pending: Set<PendingRead>;
  }
>();

// Only a continuously observed Space can certify a cached page. A new first
// subscriber starts a new epoch, even if the process has not restarted.
export function subscribeHistoryChanges(canvasId: string, receive: Listener) {
  const key = presenceSpaceKey(canvasId);
  const feed = feeds.get(key) ?? {
    epoch: randomUUID(),
    revision: 0,
    pending: new Set<PendingRead>(),
    listeners: new Set<Listener>(),
  };
  feeds.set(key, feed);
  feed.listeners.add(receive);
  receive({
    type: 'history',
    data: { epoch: feed.epoch, revision: feed.revision },
  });
  return () => {
    if (feed.listeners.delete(receive) && !feed.listeners.size)
      feeds.delete(key);
  };
}

/** Only reads in flight need a turn-change fence; an idle Space retains no thread IDs. */
export async function readObservedHistory<T>(
  canvasId: string,
  threadId: string,
  read: () => Promise<T>,
  running: () => boolean,
) {
  const key = presenceSpaceKey(canvasId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const feed = feeds.get(key);
    if (!feed) return { page: await read(), checkpoint: undefined };
    const pending = { threadId, changed: false };
    feed.pending.add(pending);
    try {
      const checkpoint = {
        epoch: feed.epoch,
        revision: feed.revision,
        running: running(),
      };
      const page = await read();
      if (feeds.get(key) === feed && !pending.changed)
        return { page, checkpoint };
    } finally {
      feed.pending.delete(pending);
    }
  }
  throw new Error('History changed repeatedly during read');
}

export function publishHistoryChange(
  canvasId: string | undefined,
  threadId: string,
  running: boolean,
) {
  if (!canvasId) return;
  const feed = feeds.get(presenceSpaceKey(canvasId));
  if (!feed) return;
  const data = {
    epoch: feed.epoch,
    revision: ++feed.revision,
    threadId,
    running,
  };
  for (const pending of feed.pending)
    if (pending.threadId === threadId) pending.changed = true;
  for (const receive of feed.listeners) receive({ type: 'history', data });
}
