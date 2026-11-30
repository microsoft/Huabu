// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { SeenChange, SeenChanges } from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  read: vi.fn<(canvasId: string) => Promise<SeenChanges>>(),
  mark: vi.fn<
    (canvasId: string, cells: readonly SeenChange[]) => Promise<SeenChanges>
  >(),
}));

vi.mock('@/api/threadChanges', () => ({
  getSeenChanges: mocks.read,
  markSeenChanges: mocks.mark,
}));

const cell = (nodeId: string, threadId = 't1'): SeenChange => ({
  threadId,
  nodeId,
  key: `${nodeId}@f`,
});
const stored = (...cells: SeenChange[]): SeenChanges => {
  const seen: SeenChanges = {};
  for (const { threadId, nodeId, key } of cells)
    seen[threadId] = { ...seen[threadId], [nodeId]: key };
  return seen;
};
/** A call that ends when the test says so. */
function held<T>() {
  let end!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    end = resolve;
  });
  return { promise, end };
}
const settled = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

// The store keeps what is still to be stored outside its state, so each
// test takes a store of its own.
async function open(canvasId = 'c1') {
  vi.resetModules();
  const { useSeenChangesStore } = await import('./seenChangesStore');
  useSeenChangesStore.getState().reset(canvasId);
  return useSeenChangesStore;
}

beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue({});
  mocks.mark.mockReset().mockResolvedValue({});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('stores what was marked in a Space the page has left there, and keeps the answer out of the next', async () => {
  const store = await open('a');
  const first = held<SeenChanges>();
  mocks.mark.mockReturnValueOnce(first.promise);
  store.getState().markSeen([cell('n1')]);
  store.getState().markSeen([cell('n2')]);

  store.getState().reset('b');
  store.getState().markSeen([cell('n9', 't9')]);
  expect(store.getState().seen).toEqual(stored(cell('n9', 't9')));

  mocks.mark.mockImplementation((canvasId, cells) =>
    Promise.resolve(canvasId === 'b' ? stored(...cells) : {}),
  );
  first.end(stored(cell('n1')));
  await settled();

  expect(mocks.mark.mock.calls).toEqual([
    ['a', [cell('n1')]],
    ['a', [cell('n2')]],
    ['b', [cell('n9', 't9')]],
  ]);
  expect(store.getState().stored).toEqual(stored(cell('n9', 't9')));
  expect(store.getState().pending).toEqual([]);
});

it('sends no more cells in one request than the route takes', async () => {
  const store = await open();
  const cells = Array.from({ length: 501 }, (_, index) => cell(`n${index}`));
  mocks.mark.mockImplementation((_canvasId, sent) =>
    Promise.resolve(stored(...sent)),
  );
  store.getState().markSeen(cells);
  await settled();
  expect(mocks.mark.mock.calls.map(([, sent]) => sent.length)).toEqual([
    500, 1,
  ]);
  expect(store.getState().pending).toEqual([]);
});

it('sends again by itself what could not be stored, and shows it as seen meanwhile', async () => {
  vi.useFakeTimers();
  const store = await open();
  mocks.mark.mockRejectedValueOnce(new Error('offline'));
  mocks.mark.mockResolvedValueOnce(stored(cell('n1')));
  store.getState().markSeen([cell('n1')]);
  await settled();
  expect(store.getState().seen).toEqual(stored(cell('n1')));
  expect(mocks.mark).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.mark).toHaveBeenCalledTimes(2);
  expect(store.getState().pending).toEqual([]);
  expect(store.getState().stored).toEqual(stored(cell('n1')));
});

it('does not take a read that crossed a write, and reads again', async () => {
  const store = await open();
  const read = held<SeenChanges>();
  mocks.read.mockReturnValueOnce(read.promise);
  const refreshing = store.getState().refresh();

  mocks.mark.mockResolvedValueOnce(stored(cell('n1')));
  store.getState().markSeen([cell('n1')]);
  await settled();
  expect(store.getState().stored).toEqual(stored(cell('n1')));

  // The read began before the write and answers after it, without the cell.
  mocks.read.mockResolvedValueOnce(stored(cell('n1'), cell('n2')));
  read.end({});
  await refreshing;
  await settled();
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(store.getState().seen).toEqual(stored(cell('n1'), cell('n2')));
});

it('does not take a read made for a Space the page has left', async () => {
  const store = await open('a');
  const read = held<SeenChanges>();
  mocks.read.mockReturnValueOnce(read.promise);
  const refreshing = store.getState().refresh();
  const stamp = store.getState().beginRead();
  store.getState().reset('b');
  read.end(stored(cell('n1')));
  await refreshing;
  store.getState().adopt(stamp, stored(cell('n2')));
  await settled();
  expect(store.getState().seen).toEqual({});
});
