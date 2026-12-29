// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/_client';

import {
  conversationOwnerKey,
  refreshConversationOwner,
  subscribeConversationOwner,
  useRemoteConversationOwnerStore,
} from './remoteConversationOwner';

import type {
  AgentConversationOwnerEvent,
  AgentConversationOwnerResponse,
} from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  getOwner: vi.fn(),
  stream: vi.fn(),
  invalidateHistory: vi.fn(),
  clearHistoryError: vi.fn(),
  claimed: false,
}));
vi.mock('@/api/agent', () => ({
  getAgentConversationOwner: mocks.getOwner,
  streamAgentConversationOwner: mocks.stream,
}));
vi.mock('./conversationTitleStore', () => ({
  invalidateConversationTitle: vi.fn(),
}));
vi.mock('./chatStore', () => ({
  useChatStore: {
    getState: () => ({
      setHistoryLoaded: mocks.invalidateHistory,
      setHistoryError: mocks.clearHistoryError,
    }),
  },
}));
vi.mock('@/hooks/agentStreamCoordinator', () => ({
  hasAgentStreamClaim: () => mocks.claimed,
}));

type Snapshot = Extract<AgentConversationOwnerEvent, { type: 'snapshot' }>;
const owner: AgentConversationOwnerResponse = {
  canvasId: 'child',
  nodeId: 'node-agent',
  threadId: 'thread',
  spaceTitle: 'Child',
  source: {
    status: 'done',
    invocationToken: 'first',
    hasAuthoredContent: true,
    agentBinding: { kind: 'internal' },
  },
};
const key = conversationOwnerKey('child', 'node-agent', 'thread');
const cleanups: Array<() => void> = [];
let receive: (event: Snapshot) => void;
let fail: (error: unknown) => void;
let signal: AbortSignal;
const snapshot = (
  revision = 1,
  value = owner,
  streamId = 'connection',
): Snapshot => ({
  type: 'snapshot',
  data: { revision, streamId, value: { state: 'ready', owner: value } },
});
const observe = (listener?: () => void) => {
  const stop = subscribeConversationOwner(
    'child',
    'node-agent',
    'thread',
    listener,
  );
  cleanups.push(stop);
  return stop;
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.claimed = false;
  mocks.getOwner.mockResolvedValue(owner);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useRemoteConversationOwnerStore.setState({ entries: {} });
  mocks.stream.mockImplementation((_canvas, _thread, callback, abortSignal) => {
    receive = callback;
    signal = abortSignal;
    return new Promise<void>((resolve, reject) => {
      fail = reject;
      abortSignal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
});
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('shares one address stream, applies full snapshots without GETs, and releases the final viewer', async () => {
  const first = observe();
  const listener = vi.fn();
  const second = observe(listener);
  receive(snapshot());
  receive(
    snapshot(2, { ...owner, source: { ...owner.source, status: 'running' } }),
  );
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner?.source
      .status,
  ).toBe('running');
  expect(listener).toHaveBeenCalledTimes(2);
  expect(mocks.stream).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.getOwner).not.toHaveBeenCalled();
  first();
  expect(signal.aborted).toBe(false);
  second();
  expect(signal.aborted).toBe(true);
});

it('ignores duplicate/older snapshots and foreign epochs, and calibrates a revision gap directly', () => {
  observe();
  receive(snapshot(2));
  mocks.invalidateHistory.mockClear();
  receive(snapshot(1, { ...owner, spaceTitle: 'Stale' }));
  receive(snapshot(2, { ...owner, spaceTitle: 'Duplicate' }));
  receive(snapshot(99, { ...owner, spaceTitle: 'Old connection' }, 'other'));
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner?.spaceTitle,
  ).toBe('Child');
  expect(mocks.invalidateHistory).not.toHaveBeenCalled();
  receive(snapshot(4, { ...owner, spaceTitle: 'Latest' }));
  expect(mocks.invalidateHistory).toHaveBeenCalledWith('thread', false);
  expect(mocks.getOwner).not.toHaveBeenCalled();
});

it('recalibrates after reconnect even if the process epoch and revision reset', () => {
  observe();
  receive(snapshot(10));
  const oldReceive = receive;
  const oldSignal = signal;
  window.dispatchEvent(new Event('focus'));
  expect(oldSignal.aborted).toBe(true);
  receive(snapshot(1, { ...owner, spaceTitle: 'Restarted' }, 'new-process'));
  oldReceive(snapshot(11, { ...owner, spaceTitle: 'Late old stream' }));
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner?.spaceTitle,
  ).toBe('Restarted');
  expect(mocks.invalidateHistory).toHaveBeenCalledTimes(2);
});

it('does not invalidate history owned by an active local send', () => {
  mocks.claimed = true;
  observe();
  receive(snapshot());
  expect(mocks.invalidateHistory).not.toHaveBeenCalled();
});

it('publishes missing ownership, retains display identity, and recovers on a later snapshot', () => {
  observe();
  receive(snapshot());
  receive({
    type: 'snapshot',
    data: {
      revision: 2,
      streamId: 'connection',
      value: {
        state: 'unavailable',
        status: 404,
        error: { message: 'Missing', code: 'conversation_owner_missing' },
      },
    },
  });
  expect(useRemoteConversationOwnerStore.getState().entries[key]).toMatchObject(
    {
      lastKnownOwner: owner,
      errorCode: 'conversation_owner_missing',
    },
  );
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner,
  ).toBeUndefined();
  receive(snapshot(3));
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.error,
  ).toBeUndefined();
  expect(mocks.getOwner).not.toHaveBeenCalled();
});

it.each(['success', 'failure'])(
  'a late HTTP %s cannot overwrite a newer snapshot or reject it',
  async (outcome) => {
    let resolve!: (value: AgentConversationOwnerResponse) => void;
    let reject!: (error: Error) => void;
    mocks.getOwner.mockReturnValueOnce(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
    );
    const read = refreshConversationOwner('child', 'node-agent', 'thread');
    observe();
    const latest = { ...owner, spaceTitle: 'Pushed' };
    receive(snapshot(1, latest));
    if (outcome === 'success') resolve(owner);
    else reject(new ApiError(503, {}, 'Old read failed'));
    await expect(read).resolves.toEqual(latest);
    expect(
      useRemoteConversationOwnerStore.getState().entries[key]?.owner,
    ).toEqual(latest);
  },
);

it('a late successful query cannot resurrect a deleted owner', async () => {
  let resolve!: (value: AgentConversationOwnerResponse) => void;
  mocks.getOwner.mockReturnValueOnce(
    new Promise((yes) => {
      resolve = yes;
    }),
  );
  const read = refreshConversationOwner('child', 'node-agent', 'thread');
  observe();
  receive({
    type: 'snapshot',
    data: {
      revision: 1,
      streamId: 'connection',
      value: {
        state: 'unavailable',
        status: 404,
        error: { message: 'Missing', code: 'conversation_owner_missing' },
      },
    },
  });
  resolve(owner);
  await expect(read).rejects.toMatchObject({ status: 404 });
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner,
  ).toBeUndefined();
});

it('keeps a fresh saved configuration when an older buffered snapshot arrives during its GET', async () => {
  observe();
  const before = { ...owner, observation: { epoch: 'server', revision: 1 } };
  receive(snapshot(1, before));
  let resolve!: (value: AgentConversationOwnerResponse) => void;
  mocks.getOwner.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const read = refreshConversationOwner('child', 'node-agent', 'thread', {
    fresh: true,
  });
  receive(
    snapshot(2, { ...before, observation: { epoch: 'server', revision: 2 } }),
  );
  const saved: AgentConversationOwnerResponse = {
    ...owner,
    source: { ...owner.source, agentMode: 'operate' },
    observation: { epoch: 'server', revision: 3 },
  };
  resolve(saved);
  await expect(read).resolves.toEqual(saved);
  receive(
    snapshot(3, { ...before, observation: { epoch: 'server', revision: 2 } }),
  );
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner,
  ).toEqual(saved);
});

it('rejects a versioned GET overtaken by a newer missing snapshot', async () => {
  observe();
  let resolve!: (value: AgentConversationOwnerResponse) => void;
  mocks.getOwner.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const read = refreshConversationOwner('child', 'node-agent', 'thread', {
    fresh: true,
  });
  receive({
    type: 'snapshot',
    data: {
      revision: 1,
      streamId: 'connection',
      value: {
        state: 'unavailable',
        status: 404,
        error: {
          message: 'Missing',
          code: 'conversation_owner_missing',
          details: { observation: { epoch: 'server', revision: 3 } },
        },
      },
    },
  });
  resolve({ ...owner, observation: { epoch: 'server', revision: 2 } });
  await expect(read).rejects.toMatchObject({ status: 404 });
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner,
  ).toBeUndefined();
});

it('does not replace a newer HTTP confirmation with an older missing snapshot', async () => {
  observe();
  const saved = { ...owner, observation: { epoch: 'server', revision: 3 } };
  mocks.getOwner.mockResolvedValueOnce(saved);
  await refreshConversationOwner('child', 'node-agent', 'thread', {
    fresh: true,
  });
  receive({
    type: 'snapshot',
    data: {
      revision: 1,
      streamId: 'connection',
      value: {
        state: 'unavailable',
        status: 404,
        error: {
          message: 'Missing',
          details: { observation: { epoch: 'server', revision: 2 } },
        },
      },
    },
  });
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.owner,
  ).toEqual(saved);
});

it('does not validate another subscriber from cached ownership before the new baseline', () => {
  useRemoteConversationOwnerStore.setState({ entries: { [key]: { owner } } });
  const first = vi.fn();
  const second = vi.fn();
  observe(first);
  observe(second);
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  receive(snapshot());
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
});

it('respects Retry-After despite focus and visibility events, then receives a full baseline', async () => {
  observe();
  fail(
    new ApiError(429, { details: { retryAfterSeconds: 5 } }, 'Rate limited'),
  );
  await vi.advanceTimersByTimeAsync(1000);
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(3999);
  expect(mocks.stream).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  receive(snapshot());
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.error,
  ).toBeUndefined();
  expect(mocks.getOwner).not.toHaveBeenCalled();
});

it('keeps validated display metadata during an unexpected transport interruption', async () => {
  observe();
  receive(snapshot());
  fail(new Error('State stream ended'));
  await vi.advanceTimersByTimeAsync(0);
  expect(useRemoteConversationOwnerStore.getState().entries[key]).toMatchObject(
    {
      owner,
      lastKnownOwner: owner,
      error: 'State stream ended',
      errorStatus: 503,
    },
  );
});

it.each([
  new TypeError('Network unavailable'),
  new ApiError(408, {}, 'Status query timed out'),
  new ApiError(503, {}, 'Server unavailable'),
])(
  'recovers an independent read failure without a new event on the healthy stream: %s',
  async (error) => {
    observe();
    receive(snapshot());
    const oldReceive = receive;
    const oldSignal = signal;
    mocks.getOwner.mockRejectedValueOnce(error);
    await expect(
      refreshConversationOwner('child', 'node-agent', 'thread'),
    ).rejects.toBe(error);
    expect(useRemoteConversationOwnerStore.getState().entries[key]?.error).toBe(
      error.message,
    );
    await vi.advanceTimersByTimeAsync(499);
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(oldSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.stream).toHaveBeenCalledTimes(2);
    expect(oldSignal.aborted).toBe(true);
    oldReceive(snapshot(99, { ...owner, nodeId: 'another-owner' }));
    expect(useRemoteConversationOwnerStore.getState().entries[key]?.error).toBe(
      error.message,
    );
    receive(snapshot());
    expect(
      useRemoteConversationOwnerStore.getState().entries[key]?.error,
    ).toBeUndefined();
    expect(mocks.getOwner).toHaveBeenCalledOnce();
  },
);

it('shares independent-read and transport retries, respects Retry-After and increases backoff', async () => {
  observe();
  observe();
  receive(snapshot());
  const limited = new ApiError(
    429,
    { details: { retryAfterSeconds: 5 } },
    'Rate limited',
  );
  mocks.getOwner.mockRejectedValueOnce(limited);
  await expect(
    refreshConversationOwner('child', 'node-agent', 'thread'),
  ).rejects.toBe(limited);
  fail(new ApiError(503, {}, 'Transport lost'));
  await vi.advanceTimersByTimeAsync(0);
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(4999);
  expect(mocks.stream).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  fail(new ApiError(503, {}, 'Still unavailable'));
  await vi.advanceTimersByTimeAsync(999);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.stream).toHaveBeenCalledTimes(3);
  receive(snapshot());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(mocks.stream).toHaveBeenCalledTimes(3);
});

it('defers independent-read recovery while hidden and cancels it with the final subscriber', async () => {
  const stop = observe();
  receive(snapshot());
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  mocks.getOwner.mockRejectedValueOnce(new ApiError(408, {}, 'Timed out'));
  await expect(
    refreshConversationOwner('child', 'node-agent', 'thread'),
  ).rejects.toMatchObject({ status: 408 });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(mocks.stream).toHaveBeenCalledOnce();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  fail(new ApiError(503, {}, 'Failed again'));
  await vi.advanceTimersByTimeAsync(0);
  stop();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
});

it('does not reconnect a healthy stream after an intervening successful owner read', async () => {
  observe();
  receive(snapshot());
  mocks.getOwner.mockRejectedValueOnce(new ApiError(503, {}, 'Temporary'));
  await expect(
    refreshConversationOwner('child', 'node-agent', 'thread'),
  ).rejects.toMatchObject({ status: 503 });
  await refreshConversationOwner('child', 'node-agent', 'thread');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(mocks.stream).toHaveBeenCalledOnce();
});

it('keeps healthy SSE when a refusal supersedes a pending owner retry', async () => {
  observe();
  receive(snapshot());
  const original = signal;
  for (const status of [503, 403]) {
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(status, {}, 'Unavailable'),
    );
    await expect(
      refreshConversationOwner('child', 'node-agent', 'thread'),
    ).rejects.toMatchObject({ status });
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(original.aborted).toBe(false);
  expect(mocks.stream).toHaveBeenCalledOnce();
});

it('still reconnects a failed transport when an independent read clears its error', async () => {
  observe();
  receive(snapshot());
  fail(new ApiError(503, {}, 'Transport lost'));
  await vi.advanceTimersByTimeAsync(0);
  await refreshConversationOwner('child', 'node-agent', 'thread');
  await vi.advanceTimersByTimeAsync(500);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 404, 409])(
  'does not automatically retry a refused owner read with status %s',
  async (status) => {
    observe();
    receive(snapshot());
    mocks.getOwner.mockRejectedValueOnce(new ApiError(status, {}, 'Refused'));
    await expect(
      refreshConversationOwner('child', 'node-agent', 'thread'),
    ).rejects.toMatchObject({ status });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.stream).toHaveBeenCalledOnce();
  },
);

it('keeps recovery blocked by a mismatched owner until a valid snapshot arrives', async () => {
  observe();
  receive(snapshot());
  mocks.getOwner.mockRejectedValueOnce(new ApiError(408, {}, 'Timed out'));
  await expect(
    refreshConversationOwner('child', 'node-agent', 'thread'),
  ).rejects.toMatchObject({ status: 408 });
  await vi.advanceTimersByTimeAsync(500);
  receive(snapshot(1, { ...owner, nodeId: 'wrong-node' }));
  expect(useRemoteConversationOwnerStore.getState().entries[key]?.error).toBe(
    'The Agent conversation owner changed',
  );
  receive(snapshot(2));
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.error,
  ).toBeUndefined();
});

it('does not let an older observation clear a newer failure during recovery', async () => {
  observe();
  const observation = { epoch: 'server', revision: 5 };
  receive(snapshot(1, { ...owner, observation }));
  const error = new ApiError(
    503,
    { details: { observation: { ...observation, revision: 6 } } },
    'Newer failure',
  );
  mocks.getOwner.mockRejectedValueOnce(error);
  await expect(
    refreshConversationOwner('child', 'node-agent', 'thread'),
  ).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(500);
  receive(snapshot(1, { ...owner, observation }));
  expect(useRemoteConversationOwnerStore.getState().entries[key]?.error).toBe(
    error.message,
  );
  receive(
    snapshot(2, { ...owner, observation: { ...observation, revision: 7 } }),
  );
  expect(
    useRemoteConversationOwnerStore.getState().entries[key]?.error,
  ).toBeUndefined();
});

it('keeps a shared explicit read alive until its last caller cancels', async () => {
  mocks.getOwner.mockImplementation(
    (_canvas, _thread, requestSignal: AbortSignal) =>
      new Promise((_resolve, reject) =>
        requestSignal.addEventListener('abort', () =>
          reject(requestSignal.reason),
        ),
      ),
  );
  const a = new AbortController();
  const b = new AbortController();
  const first = refreshConversationOwner('child', 'node-agent', 'thread', {
    signal: a.signal,
  });
  const second = refreshConversationOwner('child', 'node-agent', 'thread', {
    signal: b.signal,
  });
  const firstRejected = expect(first).rejects.toMatchObject({
    name: 'AbortError',
  });
  a.abort();
  await firstRejected;
  expect(mocks.getOwner.mock.calls[0][2].aborted).toBe(false);
  const secondRejected = expect(second).rejects.toMatchObject({
    name: 'AbortError',
  });
  b.abort();
  await secondRejected;
  expect(mocks.getOwner.mock.calls[0][2].aborted).toBe(true);
});
