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
import {
  createFakeSpaceServer,
  FAKE_LINEAGE,
} from './canvasStore/sync/testing/fakeExecuteServer';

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
const server = createFakeSpaceServer();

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

describe('loading a Space with a Frame a retired lock pinned', () => {
  it('leaves its geometry as stored and sends nothing, then forgets the lock', async () => {
    // Wide enough that the header-inset migration would rewrite an unlocked
    // Hug Frame; the lock kept it out, and still does.
    const pinned = {
      id: 'node-pinned',
      type: 'frame',
      position: { x: 100, y: 100 },
      style: { width: 1000, height: 800 },
      measured: { width: 1000, height: 800 },
      draggable: false,
      className: 'nopan',
      data: { type: 'frame', label: 'Pinned', sizing: 'hug', locked: true },
    } as Node;
    const inner = {
      ...note('node-inner'),
      parentId: pinned.id,
      position: { x: 20, y: 20 },
      style: { width: 400, height: 400 },
    } as Node;
    server.reset([pinned, inner], [], 1);
    api.getCanvas.mockImplementation(async (canvasId: string) => ({
      canvasId,
      title: 'Legacy',
      version: server.state.version,
      basis: server.basis(),
      state: { nodes: server.state.nodes, edges: server.state.edges },
    }));
    vi.useRealTimers();

    await state().loadCanvas(SPACE);

    expect(api.postCanvasExecute).not.toHaveBeenCalled();
    const loaded = state().nodes.find((node) => node.id === pinned.id);
    expect(loaded?.position).toEqual({ x: 100, y: 100 });
    expect(loaded?.style).toMatchObject({ width: 1000, height: 800 });
    expect(loaded?.draggable).toBeUndefined();
    expect(loaded?.className).toBeUndefined();
    expect(loaded?.data).not.toHaveProperty('locked');
  });
});
