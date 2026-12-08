// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  postCanvasExecute: vi.fn(),
  getCanvas: vi.fn(),
  putNodeContent: vi.fn(),
  postCanvasEvents: vi.fn(),
}));
vi.mock('../api', async (actual) => ({
  ...(await actual<typeof apiModule>()),
  ...api,
}));
vi.mock('../api/canvas', async (actual) => ({
  ...(await actual<typeof canvasApiModule>()),
  ...api,
}));
vi.mock('@/components/Common/Toast', () => ({
  toast: vi.fn(() => 'toast-id'),
  dismissToast: vi.fn(),
}));

import { canvasHistoryManager } from './canvasHistoryManager';
import useCanvasStore, {
  resetCanvasSyncForTests,
  setCanvasSyncLineageForTests,
} from './canvasStore';
import { FAKE_LINEAGE } from './canvasStore/sync/testing/fakeExecuteServer';

import type * as apiModule from '../api';
import type * as canvasApiModule from '../api/canvas';
import type { Delta } from '@huabu/shared/canvas-engine';
import type { Node } from '@xyflow/react';

/**
 * The retired node lock left `draggable: false`, a `nopan` class and
 * `data.locked` on a node. Loading forgets them; a node can also reach an open
 * page later, e.g. when an Agent's deletion is reverted and the node comes
 * back as stored.
 */

const SPACE = 'space-legacy-lock';
const state = () => useCanvasStore.getState();

const note = (id: string): Node => ({
  id,
  type: 'note',
  position: { x: 0, y: 0 },
  style: { width: 100, height: 100 },
  data: {
    type: 'note',
    label: id,
    content: '',
    heightMode: 'fixed',
    style: { accent: 'white' },
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetCanvasSyncForTests();
  setCanvasSyncLineageForTests(SPACE, FAKE_LINEAGE);
  canvasHistoryManager.activate(SPACE, true);
  state()._setStateRaw({
    canvasId: SPACE,
    canvasTitle: 'Legacy',
    nodes: [note('node-open')],
    edges: [],
    version: 1,
    isLoading: false,
    canUndo: false,
    canRedo: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a node a retired lock pinned, arriving in an update', () => {
  it('is freed like one that was there at load', () => {
    const legacy: Node = {
      ...note('node-legacy'),
      draggable: false,
      className: 'nopan',
      data: { ...note('node-legacy').data, locked: true },
    };
    state().applyServerDeltas(
      [{ type: 'INSERT_NODE', node: legacy } as unknown as Delta],
      2,
      {
        mutatedNodeIds: [],
        deletedNodeIds: [],
        contentEditedNodeIds: [],
        deferredFitFrameIds: [],
      },
    );

    const arrived = state().nodes.find((node) => node.id === 'node-legacy');
    expect(arrived).toBeDefined();
    expect(arrived?.draggable).toBeUndefined();
    expect(arrived?.className).toBeUndefined();
    expect(arrived?.data).not.toHaveProperty('locked');
    // The node that was already here is untouched.
    expect(state().nodes.find((node) => node.id === 'node-open')).toBe(
      state().nodes[0],
    );
  });
});
