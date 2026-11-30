// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { ApiError } from '@/api/_client';
import { getSeenChanges, markSeenChanges } from '@/api/threadChanges';

import type { SeenChange, SeenChanges } from '@huabu/shared';

/**
 * What this person has seen of the changes Agents made in the Space on
 * screen: conversation → node → the state of the review they saw.
 *
 * The server keeps it, one record per person per Space, so a node seen on
 * one device is seen on the others. This store is the page's copy: what the
 * server last said, with the cells this page has marked and the server has
 * not yet confirmed laid over it, so a mark does not flicker back while its
 * write is on the way.
 */
interface SeenChangesState {
  /** What the server last said. */
  stored: SeenChanges;
  /** Cells marked here whose write has not been confirmed. */
  pending: SeenChange[];
  /** `stored` with `pending` laid over it: what the marks are judged by. */
  seen: SeenChanges;
  /**
   * Note that a read of the server starts now. What it brings is taken only
   * with this, and only while it is still {@link ReadStamp fresh}.
   */
  beginRead: () => ReadStamp;
  /** Take the cells of some conversations from a read of the server. */
  adopt: (stamp: ReadStamp, seen: SeenChanges) => void;
  /** Read the whole record again; another device may have written it. */
  refresh: () => Promise<void>;
  /** Mark cells seen, here at once and on the server. */
  markSeen: (cells: readonly SeenChange[]) => void;
  /** Start over for the Space the page shows now. */
  reset: (canvasId: string) => void;
}

/**
 * When a read of the server began. A read is fresh while the page still
 * shows the Space it was made for, no write has started or ended since —
 * the answer of a read that crossed a write may lack what the write stored,
 * and would take a mark the server holds back off the page — and no read
 * begun after it has been taken, which knows more than it does.
 */
export interface ReadStamp {
  space: number;
  writes: number;
  read: number;
}

function overlay(stored: SeenChanges, pending: readonly SeenChange[]) {
  if (pending.length === 0) return stored;
  const seen: SeenChanges = { ...stored };
  for (const { threadId, nodeId, key } of pending)
    seen[threadId] = { ...seen[threadId], [nodeId]: key };
  return seen;
}

/** As many cells as one request may carry; the route refuses more. */
const WRITE_BATCH = 500;
/** The first wait before sending again what could not be stored. */
const RETRY_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/** The Space the page shows, and a count that changes when it does. */
let current = '';
let space = 0;
/**
 * What is still to be stored, by Space: cells marked in a Space the page
 * has since left are stored there all the same.
 */
const outbox = new Map<string, SeenChange[]>();
/** One write at a time; what is marked meanwhile goes with the next. */
let writing = false;
/** Counts every start and every end of a write: see {@link ReadStamp}. */
let writes = 0;
/** A read was asked for while a write was out: made when the write ends. */
let wanted = false;
/** Counts the reads begun, and the latest of them that was taken. */
let reads = 0;
let taken = 0;
/** Spaces whose last write failed: left alone until the wait is over. */
const waiting = new Set<string>();
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;

export const useSeenChangesStore = create<SeenChangesState>((set, get) => {
  const settle = (stored: SeenChanges, pending: SeenChange[]) =>
    set({ stored, pending, seen: overlay(stored, pending) });

  const fresh = (stamp: ReadStamp) =>
    stamp.space === space &&
    stamp.writes === writes &&
    !writing &&
    stamp.read > taken;
  /** A read that a write crossed: what it brings is to be read again. */
  const crossed = (stamp: ReadStamp) =>
    stamp.space === space && (stamp.writes !== writes || writing);

  const flush = async (): Promise<void> => {
    if (writing) return;
    const [canvasId, queued] =
      [...outbox].find(([id]) => !waiting.has(id)) ?? [];
    if (canvasId === undefined || !queued) return;
    const sent = queued.slice(0, WRITE_BATCH);
    writing = true;
    writes += 1;
    let stored: SeenChanges;
    try {
      stored = await markSeenChanges(canvasId, sent);
    } catch (error) {
      console.error('[seenChanges] Could not record what was seen', error);
      // With what was marked while the write was on its way.
      const unsent = outbox.get(canvasId) ?? [];
      outbox.delete(canvasId);
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429
      ) {
        // Refused, as for a Space that is gone: sending again would be
        // refused again. The cells were not stored, and no longer show so.
        if (canvasId === current)
          settle(
            get().stored,
            get().pending.filter((cell) => !unsent.includes(cell)),
          );
        queueMicrotask(() => void flush());
        return;
      }
      // The cells stay queued, and this page keeps showing them as seen.
      // They are sent again after a wait that grows with each failure in a
      // row, and at once with the next mark in that Space. Other Spaces
      // are not held up by one that is out of reach.
      outbox.set(canvasId, unsent);
      waiting.add(canvasId);
      failures += 1;
      retry ??= setTimeout(
        () => {
          retry = undefined;
          waiting.clear();
          void flush();
        },
        Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS),
      );
      queueMicrotask(() => void flush());
      return;
    } finally {
      writing = false;
      writes += 1;
      if (wanted) {
        wanted = false;
        queueMicrotask(() => void get().refresh());
      }
    }
    failures = 0;
    // What was marked while this write was on its way is still queued.
    const rest = (outbox.get(canvasId) ?? []).filter(
      (cell) => !sent.includes(cell),
    );
    if (rest.length > 0) outbox.set(canvasId, rest);
    else outbox.delete(canvasId);
    // The answer is the Space's it was sent to: a page that has moved on
    // holds another Space's cells now.
    if (canvasId === current)
      settle(
        stored,
        get().pending.filter((cell) => !sent.includes(cell)),
      );
    await flush();
  };

  return {
    stored: {},
    pending: [],
    seen: {},

    beginRead: () => {
      reads += 1;
      return { space, writes, read: reads };
    },

    adopt: (stamp, seen) => {
      // Its cells are taken; it says nothing of the others, so a whole read
      // begun before it may still be taken after it.
      if (fresh(stamp)) settle({ ...get().stored, ...seen }, get().pending);
      // Not taken: the whole record is read instead, once no write is out.
      else if (crossed(stamp)) void get().refresh();
    },

    refresh: async () => {
      if (!current) return;
      // A read that crosses a write is not taken; it is made when it ends.
      if (writing) {
        wanted = true;
        return;
      }
      const stamp = get().beginRead();
      try {
        const stored = await getSeenChanges(current);
        if (fresh(stamp)) {
          taken = stamp.read;
          settle(stored, get().pending);
        } else if (crossed(stamp)) void get().refresh();
      } catch (error) {
        console.error('[seenChanges] Could not read what was seen', error);
      }
    },

    markSeen: (cells) => {
      if (!current) return;
      const { seen, stored, pending } = get();
      const marked = cells.filter(
        ({ threadId, nodeId, key }) => seen[threadId]?.[nodeId] !== key,
      );
      if (marked.length === 0) return;
      settle(stored, [...pending, ...marked]);
      outbox.set(current, [...(outbox.get(current) ?? []), ...marked]);
      waiting.delete(current);
      void flush();
    },

    reset: (canvasId) => {
      current = canvasId;
      space += 1;
      // What this Space still has queued shows as seen here again.
      settle({}, [...(outbox.get(canvasId) ?? [])]);
    },
  };
});
