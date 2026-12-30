// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { presenceSpaceKey } from '../canvas/presence-space-key.js';

import type { HistoryChange, HistoryPosition } from '@huabu/shared';

type Listener = (change: HistoryChange) => void;
const feeds = new Map<string, HistoryPosition & { listeners: Set<Listener> }>();

// Only a continuously observed Space can certify a cached page. A new first
// subscriber starts a new epoch, even if the process has not restarted.
export function subscribeHistoryChanges(canvasId: string, receive: Listener) {
  const key = presenceSpaceKey(canvasId);
  const feed = feeds.get(key) ?? {
    epoch: randomUUID(),
    revision: 0,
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

export function historyPosition(canvasId: string): HistoryPosition | undefined {
  const feed = feeds.get(presenceSpaceKey(canvasId));
  if (feed) return { epoch: feed.epoch, revision: feed.revision };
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
  for (const receive of feed.listeners) receive({ type: 'history', data });
}
