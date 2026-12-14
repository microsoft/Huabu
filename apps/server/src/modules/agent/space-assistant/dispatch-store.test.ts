// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const records = vi.hoisted(() => {
  let value: unknown = null;
  return {
    get: vi.fn(async () => structuredClone(value)),
    update: vi.fn(async (_key: unknown, change: (v: unknown) => unknown) => {
      value = structuredClone(change(structuredClone(value)));
      return value;
    }),
    reset: () => {
      value = null;
    },
    raw: () => value,
    set: (next: unknown) => {
      value = next;
    },
  };
});

vi.mock('../../storage/index.js', () => ({
  getServerRecords: () => records,
}));

import { dispatchStore } from './dispatch-store.js';

import type { SpaceDispatchBody } from '@huabu/shared';

const body = (requestId: string): SpaceDispatchBody => ({
  requestId,
  canvasId: 'space-1',
  turn: {
    content: 'hello',
    canvasContext: { selectedNodes: [] },
  },
  placement: { x: 1, y: 2 },
  sourceNodeIds: [],
  agentBinding: { kind: 'internal' },
});

const context = {
  workspaceId: 'w1',
  owner: null,
  routerProfileId: 'claude',
};

beforeEach(() => records.reset());

describe('dispatchStore', () => {
  it('adds a dispatch once per request id', async () => {
    const first = await dispatchStore.add(body('r1'), context, 10);
    const again = await dispatchStore.add(body('r1'), context, 99);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.record.createdAt).toBe(10);
    expect(await dispatchStore.open()).toHaveLength(1);
  });

  it('lists only unsettled dispatches, oldest first', async () => {
    await dispatchStore.add(body('b'), context, 20);
    await dispatchStore.add(body('a'), context, 10);
    await dispatchStore.add(body('c'), context, 30);
    await dispatchStore.update('c', { stage: 'done' });
    await dispatchStore.update('b', { stage: 'decided' });
    expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
      'a',
      'b',
    ]);
  });

  it('drops what a settled dispatch carried but keeps its words', async () => {
    await dispatchStore.add(body('r1'), context);
    const done = await dispatchStore.update('r1', { stage: 'done' });
    expect(done?.body.turn).toEqual({ content: 'hello' });
  });

  it('keeps what a failed dispatch carried, the only copy of a message already sent', async () => {
    await dispatchStore.add(body('r1'), context);
    const failed = await dispatchStore.update('r1', { stage: 'failed' });
    expect(failed?.body.turn.canvasContext).toBeDefined();
  });

  it('keeps what an open dispatch carries', async () => {
    await dispatchStore.add(body('r1'), context);
    const open = await dispatchStore.update('r1', { stage: 'decided' });
    expect(open?.body.turn.canvasContext).toBeDefined();
  });

  it('answers undefined for an unknown dispatch', async () => {
    expect(await dispatchStore.get('nope')).toBeUndefined();
    expect(
      await dispatchStore.update('nope', { stage: 'done' }),
    ).toBeUndefined();
  });

  it('forgets old settled dispatches but never an open one', async () => {
    await dispatchStore.add(body('old'), context, 0);
    await dispatchStore.update('old', { stage: 'done' }, 1);
    await dispatchStore.add(body('open'), context, 0);
    await dispatchStore.add(body('new'), context, 2 * 24 * 60 * 60_000);
    expect(await dispatchStore.get('old')).toBeUndefined();
    expect(await dispatchStore.get('open')).toBeDefined();
  });

  it('starts empty when the stored queue is damaged', async () => {
    records.set({ version: 2, nonsense: true });
    expect(await dispatchStore.open()).toEqual([]);
    const { created } = await dispatchStore.add(body('r1'), context);
    expect(created).toBe(true);
  });
});
