// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  executeCanvasCommands,
  rerouteAllEdges,
  seedNodeOrder,
  solveStructuredFrameLayout,
} from '@huabu/shared/canvas-engine';

const api = vi.hoisted(() => ({
  postCanvasExecute: vi.fn(),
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

import {
  isHeightCommitSuspended,
  onHeightCommitsSettled,
  resumeHeightCommits,
  suspendHeightCommits,
} from '@/components/Nodes/shared/height/commitSuspension';
import { resolveUiIntent } from '@/handler/canvasCommand/uiIntent';

import { canvasHistoryManager } from './canvasHistoryManager';
import useCanvasStore, { resetCanvasSyncForTests } from './canvasStore';
import { createFakeSpaceServer } from './canvasStore/sync/testing/fakeExecuteServer';
import { useGesturePreviewStore } from './gesturePreviewStore';

import type * as apiModule from '../api';
import type * as canvasApiModule from '../api/canvas';
import type { Edge, Node, ReactFlowInstance, XYPosition } from '@xyflow/react';

const state = () => useCanvasStore.getState();
const right = { sourceHandle: 'right-source', targetHandle: 'left-target' };
const down = { sourceHandle: 'bottom-source', targetHandle: 'top-target' };
const up = { sourceHandle: 'top-source', targetHandle: 'bottom-target' };
const left = { sourceHandle: 'left-source', targetHandle: 'right-target' };

function note(
  id: string,
  x: number,
  y: number,
  extra: Partial<Node> = {},
): Node {
  return {
    id,
    type: 'note',
    position: { x, y },
    style: { width: 100, height: 100 },
    data: { heightMode: 'fixed' },
    ...extra,
  };
}

function edge(source: string, target: string): Edge {
  return { id: `edge-${source}-${target}`, source, target };
}

// Structure edits are sent as execute requests. The stand-in server runs
// them through the real engine, so "persisted" below means its copy of the
// Space ended up in that state.
const server = createFakeSpaceServer();

function seed(nodes: Node[], edges: Edge[]) {
  const routed = rerouteAllEdges(nodes, edges);
  state()._setStateRaw({ nodes, edges: routed });
  server.reset(nodes, routed);
}

function node(id: string): Node {
  const found = state().nodes.find((n) => n.id === id);
  if (!found) throw new Error(`Missing node fixture: ${id}`);
  return found;
}

// Only transport is mocked. Exercise the actual RF callbacks, resolver,
// shared post-effects, history, and debounced structure persistence.
function start(ids: string[]) {
  const nodes = ids.map(node);
  state().onNodeDragStart(
    new MouseEvent('mousedown', { altKey: true }),
    nodes[0],
    nodes,
  );
}

function move(id: string, position: XYPosition, dragging: boolean) {
  state().onNodesChange([{ type: 'position', id, position, dragging }]);
}

function stop(ids: string[]) {
  const nodes = ids.map(node);
  state().onNodeDragStop(new MouseEvent('mouseup'), nodes[0], nodes);
}

function drag(id: string, position: XYPosition) {
  start([id]);
  move(id, position, true);
  move(id, position, false);
  stop([id]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  canvasHistoryManager.activate('routing-canvas', true);
  state()._setStateRaw({
    nodes: [],
    edges: [],
    canvasId: 'routing-canvas',
    canvasTitle: 'Routing',
    version: 1,
    isLoading: false,
    rfInstance: null,
    canvasWrapper: null,
  });
  server.reset([], []);
  resetCanvasSyncForTests();
  api.postCanvasExecute.mockImplementation(async (canvasId, request) =>
    server.execute(canvasId, request),
  );
  api.postCanvasEvents.mockResolvedValue({ success: true });
});

afterEach(() => {
  state().endActiveDragSession();
  resumeHeightCommits('node-drag');
  canvasHistoryManager.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('edge routing after real node drags', () => {
  it.each(['free', 'column', 'row', 'grid'])(
    'moves a fully covered %s Frame, preserving child geometry, selection, persistence, and one-step history',
    async (layoutMode) => {
      seed(
        [
          note('frame', 100, 200, {
            type: 'frame',
            data: { sizing: 'manual', layoutMode },
            style: { width: 400, height: 300 },
          }),
          note('a', 30, 80, { parentId: 'frame', selected: true }),
          note('b', 200, 80, { parentId: 'frame', selected: true }),
          note('outside', 800, 200),
        ],
        [edge('a', 'outside')],
      );
      const before = state().nodes;
      start(['frame']);
      const changes = (dragging: boolean) =>
        ['frame'].map((id) => ({
          type: 'position' as const,
          id,
          position: { x: 700, y: 300 },
          dragging,
        }));
      state().onNodesChange(changes(true));
      expect(node('frame').position).toEqual({ x: 700, y: 300 });
      state().onNodeDrag(new MouseEvent('mousemove'), node('frame'), [
        node('frame'),
      ]);
      vi.advanceTimersToNextFrame();
      state().onNodesChange(changes(false));
      stop(['frame']);
      expect(node('frame').position).toEqual({ x: 700, y: 300 });
      expect(node('frame').selected).toBeUndefined();
      for (const id of ['a', 'b']) {
        expect(node(id)).toMatchObject({
          selected: true,
          parentId: 'frame',
          position: before.find((entry) => entry.id === id)?.position,
        });
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(server.requests).toHaveLength(1);
      expect(server.state.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'frame',
            position: { x: 700, y: 300 },
          }),
          expect.objectContaining({
            id: 'a',
            parentId: 'frame',
            // The engine re-flows a structured Frame named by a geometry
            // command. These children were seeded outside any slot, so only
            // the free Frame keeps them where the fixture put them.
            ...(layoutMode === 'free' ? { position: { x: 30, y: 80 } } : {}),
          }),
        ]),
      );
      state().undo();
      expect(node('frame').position).toEqual({ x: 100, y: 200 });
      expect(canvasHistoryManager.canUndo).toBe(false);
      state().redo();
      expect(node('frame').position).toEqual({ x: 700, y: 300 });
    },
  );

  it('cancels inferred Frame movement and clears it before the next single-node drag', () => {
    seed(
      [
        note('frame', 100, 200, {
          type: 'frame',
          data: { sizing: 'manual' },
          style: { width: 400, height: 300 },
        }),
        note('a', 30, 80, { parentId: 'frame', selected: true }),
        note('b', 200, 80, { parentId: 'frame', selected: true }),
      ],
      [],
    );
    start(['frame']);
    move('frame', { x: 130, y: 220 }, true);
    expect(isHeightCommitSuspended()).toBe(true);
    expect(node('frame').position).toEqual({ x: 130, y: 220 });
    state().cancelActiveNodeDrag();
    expect(isHeightCommitSuspended()).toBe(false);
    expect(node('frame').position).toEqual({ x: 100, y: 200 });
    expect(state().nodes.some((entry) => entry.dragging)).toBe(false);
    expect(canvasHistoryManager.canUndo).toBe(false);
    start(['a']);
    move('a', { x: 60, y: 100 }, true);
    expect(node('frame').position).toEqual({ x: 100, y: 200 });
    expect(node('a').position).toEqual({ x: 60, y: 100 });
    state().cancelActiveNodeDrag();
  });

  it('releases drag height work only after geometry restoration without clearing other holds', () => {
    seed([note('a', 10, 20)], []);
    suspendHeightCommits('viewport');
    const settled = vi.fn(() =>
      expect(node('a').position).toEqual({ x: 10, y: 20 }),
    );
    const unsubscribe = onHeightCommitsSettled(settled);
    try {
      start(['a']);
      move('a', { x: 60, y: 80 }, true);
      state().cancelActiveNodeDrag();
      expect(isHeightCommitSuspended()).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      resumeHeightCommits('viewport');
      expect(settled).toHaveBeenCalledOnce();
      expect(isHeightCommitSuspended()).toBe(false);
    } finally {
      unsubscribe();
      resumeHeightCommits('viewport');
    }
  });

  it.each(['column', 'row'] as const)(
    'uses the release track when the next %s preview frame has not run',
    (axis) => {
      const field = axis === 'column' ? 'frameColumn' : 'frameRow';
      const nodes = [
        note('frame', 0, 0, {
          type: 'frame',
          data: { sizing: 'manual', layoutMode: axis, gridCount: 2 },
          style: { width: 800, height: 800 },
        }),
        ...Array.from({ length: 4 }, (_, index) =>
          note(`child-${index}`, 20 + index * 120, 64 + index * 120, {
            parentId: 'frame',
            data: { heightMode: 'fixed', [field]: Math.floor(index / 2) },
          }),
        ),
      ];
      const layout = solveStructuredFrameLayout(nodes, 'frame');
      if (!layout) throw new Error('Missing structured layout');
      seed(
        nodes.map((entry) => ({
          ...entry,
          position: layout.childPositions.get(entry.id) ?? entry.position,
        })),
        [],
      );
      const instance: Pick<
        ReactFlowInstance,
        'screenToFlowPosition' | 'getZoom'
      > = {
        screenToFlowPosition: (point) => point,
        getZoom: () => 1,
      };
      state()._setStateRaw({
        rfInstance: instance as ReactFlowInstance,
      });
      const first = node('child-0').position;
      const second = node('child-2').position;
      const event = (type: string, position: XYPosition) =>
        new MouseEvent(type, {
          clientX: position.x + 40,
          clientY: position.y + 30,
          altKey: true,
        });
      start(['child-1']);
      move('child-1', first, true);
      state().onNodeDrag(event('mousemove', first), node('child-1'), [
        node('child-1'),
      ]);
      vi.advanceTimersToNextFrame();
      expect(
        useGesturePreviewStore.getState().structuredDropPreview?.masonry
          ?.target,
      ).toEqual({ kind: 'into-existing', slot: 0 });
      move('child-1', second, true);
      state().onNodeDrag(event('mousemove', second), node('child-1'), [
        node('child-1'),
      ]);
      expect(
        useGesturePreviewStore.getState().structuredDropPreview?.masonry
          ?.target,
      ).toEqual({ kind: 'into-existing', slot: 0 });
      move('child-1', second, false);
      state().onNodeDragStop(event('mouseup', second), node('child-1'), [
        node('child-1'),
      ]);
      expect(node('child-1').data[field]).toBe(1);
      expect(
        useGesturePreviewStore.getState().structuredDropPreview,
      ).toBeNull();
      vi.advanceTimersToNextFrame();
      expect(
        useGesturePreviewStore.getState().structuredDropPreview,
      ).toBeNull();
    },
  );

  it.each(['column', 'row'] as const)(
    'previews a %s node that stays where the release puts it, when the rest of the selection leaves',
    (axis) => {
      // `a` is long along the track and `b` short, so a cursor past the end
      // of the Frame is still within reach of it for `a` and not for `b`:
      // `a` stays, `b` leaves, and the Frame closes up behind `b`.
      const column = axis === 'column';
      const field = column ? 'frameColumn' : 'frameRow';
      const along = column ? 'y' : 'x';
      const sized = (extent: number) =>
        column
          ? { width: 120, height: extent }
          : { width: extent, height: 120 };
      const extents = { a: 300, b: 40, t1: 60, t2: 60 };
      const nodes = seedNodeOrder([
        note('frame', 0, 0, {
          type: 'frame',
          data: {
            sizing: 'manual',
            layoutMode: axis,
            gridCount: 1,
            layoutOrder: [['a', 'b', 't1', 't2']],
          },
          style: { width: 700, height: 700 },
        }),
        ...Object.entries(extents).map(([id, extent]) =>
          note(id, 0, 0, {
            parentId: 'frame',
            data: { heightMode: 'fixed', [field]: 0 },
            style: sized(extent),
            measured: sized(extent),
          }),
        ),
      ]);
      const layout = solveStructuredFrameLayout(nodes, 'frame');
      if (!layout) throw new Error('Missing structured layout');
      seed(
        nodes.map((entry) => ({
          ...entry,
          position: layout.childPositions.get(entry.id) ?? entry.position,
        })),
        [],
      );
      const instance: Pick<
        ReactFlowInstance,
        'screenToFlowPosition' | 'getZoom'
      > = {
        screenToFlowPosition: (point) => point,
        getZoom: () => 1,
      };
      state()._setStateRaw({ rfInstance: instance as ReactFlowInstance });

      // Both move by the same amount; the cursor, on `a`, ends 100 past the
      // Frame's far edge.
      const grab = 30;
      const shift = 700 + 100 - grab - node('a').position[along];
      const moved = (id: string) => ({
        ...node(id).position,
        [along]: node(id).position[along] + shift,
      });
      const to = { a: moved('a'), b: moved('b') };
      const event = (type: string) =>
        new MouseEvent(type, {
          clientX: to.a.x + (column ? 40 : grab),
          clientY: to.a.y + (column ? grab : 40),
          altKey: true,
        });
      start(['a', 'b']);
      move('a', to.a, true);
      move('b', to.b, true);
      state().onNodeDrag(event('mousemove'), node('a'), [node('a'), node('b')]);
      vi.advanceTimersToNextFrame();
      const preview = useGesturePreviewStore.getState().structuredDropPreview;
      expect(preview?.frameId).toBe('frame');

      move('a', to.a, false);
      move('b', to.b, false);
      state().onNodeDragStop(event('mouseup'), node('a'), [
        node('a'),
        node('b'),
      ]);
      expect(node('b').parentId).toBeUndefined();
      expect(node('a').parentId).toBe('frame');
      // The Frame stands at the origin, so local and canvas positions agree.
      expect(node('a').position).toEqual({ x: preview?.x, y: preview?.y });
    },
  );

  it.each(['column', 'row'] as const)(
    'commits a selection released between two %s tracks to the track the preview kept',
    (axis) => {
      const column = axis === 'column';
      const field = column ? 'frameColumn' : 'frameRow';
      const across = column ? 'x' : 'y';
      const nodes = seedNodeOrder([
        note('frame', 0, 0, {
          type: 'frame',
          data: {
            sizing: 'manual',
            layoutMode: axis,
            gridCount: 2,
            layoutOrder: [
              ['a', 'b', 'p'],
              ['q1', 'q2'],
            ],
          },
          style: { width: 800, height: 800 },
        }),
        ...['a', 'b', 'p', 'q1', 'q2'].map((id) =>
          note(id, 0, 0, {
            parentId: 'frame',
            data: { heightMode: 'fixed', [field]: id.startsWith('q') ? 1 : 0 },
          }),
        ),
      ]);
      const layout = solveStructuredFrameLayout(nodes, 'frame');
      // Where each track starts and ends across the Frame.
      const edges = column
        ? layout?.columnTracks?.map((track) => ({
            start: track.left,
            end: track.left + track.width,
          }))
        : layout?.rowTracks?.map((track) => ({
            start: track.top,
            end: track.top + track.height,
          }));
      if (!layout || !edges) throw new Error('Missing structured layout');
      seed(
        nodes.map((entry) => ({
          ...entry,
          position: layout.childPositions.get(entry.id) ?? entry.position,
        })),
        [],
      );
      const instance: Pick<
        ReactFlowInstance,
        'screenToFlowPosition' | 'getZoom'
      > = {
        screenToFlowPosition: (point) => point,
        getZoom: () => 1,
      };
      state()._setStateRaw({ rfInstance: instance as ReactFlowInstance });

      const start0 = { a: node('a').position, b: node('b').position };
      // Move the pair so that the cursor, 10 into `a`, is at `at` across
      // the tracks.
      const dragTo = (at: number) => {
        const shift = at - 10 - start0.a[across];
        const to = {
          a: { ...start0.a, [across]: start0.a[across] + shift },
          b: { ...start0.b, [across]: start0.b[across] + shift },
        };
        move('a', to.a, true);
        move('b', to.b, true);
        return new MouseEvent('mousemove', {
          clientX: to.a.x + 10,
          clientY: to.a.y + 10,
          altKey: true,
        });
      };
      start(['a', 'b']);
      // Over track 1 first, then back into the gutter, nearer track 0.
      state().onNodeDrag(dragTo(edges[1].start + 20), node('a'), [
        node('a'),
        node('b'),
      ]);
      vi.advanceTimersToNextFrame();
      const gutter = edges[0].end + (edges[1].start - edges[0].end) / 4;
      const release = dragTo(gutter);
      state().onNodeDrag(release, node('a'), [node('a'), node('b')]);
      vi.advanceTimersToNextFrame();
      const preview = useGesturePreviewStore.getState().structuredDropPreview;
      expect(preview?.masonry?.target).toEqual({
        kind: 'into-existing',
        slot: 1,
      });

      move('a', node('a').position, false);
      move('b', node('b').position, false);
      state().onNodeDragStop(
        new MouseEvent('mouseup', {
          clientX: release.clientX,
          clientY: release.clientY,
          altKey: true,
        }),
        node('a'),
        [node('a'), node('b')],
      );
      expect(node('a').position).toEqual({ x: preview?.x, y: preview?.y });
      expect([node('a').data[field], node('b').data[field]]).toEqual([1, 1]);
    },
  );

  it('reselects ports on release even when a free move applies no commands', async () => {
    seed([note('s', 0, 0), note('t', 300, 0)], [edge('s', 't')]);
    const before = state().edges;
    start(['t']);
    move('t', { x: 0, y: 300 }, true);
    expect(state().edges).toBe(before);
    move('t', { x: 0, y: 300 }, false);
    const resolution = resolveUiIntent(
      {
        type: 'NODE_DRAG_STOP',
        draggedNodeIds: ['t'],
      },
      state(),
    );
    const result = executeCanvasCommands(
      { commands: resolution.commands },
      state(),
    );
    expect(result.commandResults.some((command) => command.applied)).toBe(
      false,
    );
    stop(['t']);
    expect(state().edges[0]).toMatchObject(down);

    await vi.advanceTimersByTimeAsync(2000);
    expect(server.requests).toHaveLength(1);
    expect(server.state.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 't',
          position: { x: 0, y: 300 },
        }),
      ]),
    );
    expect(server.state.edges).toEqual([expect.objectContaining(down)]);
    // The server's answer leaves this page as it was.
    expect(node('t').position).toEqual({ x: 0, y: 300 });
    expect(state().edges[0]).toMatchObject(down);
  });

  it('adapts on successive moves to each side of the other node', () => {
    seed([note('s', 0, 0), note('t', 300, 0)], [edge('s', 't')]);
    for (const [position, handles] of [
      [{ x: 0, y: 300 }, down],
      [{ x: -300, y: 0 }, left],
      [{ x: 0, y: -300 }, up],
      [{ x: 300, y: 0 }, right],
    ] as const) {
      drag('t', position);
      expect(state().edges[0]).toMatchObject(handles);
    }
  });

  it('recalculates all branches when the common parent is moved below the row', () => {
    seed(
      [
        note('hub', 300, 0),
        note('a', 0, 200),
        note('b', 300, 200),
        note('c', 600, 200),
      ],
      ['a', 'b', 'c'].map((id) => edge('hub', id)),
    );
    for (const e of state().edges) expect(e).toMatchObject(down);
    drag('hub', { x: 300, y: 500 });
    for (const e of state().edges) expect(e).toMatchObject(up);
  });

  it('recalculates edges of descendants when only their containing frame moves', () => {
    seed(
      [
        note('frame', 0, 0, {
          type: 'frame',
          data: { sizing: 'manual' },
          style: { width: 200, height: 200 },
        }),
        note('s', 50, 50, { parentId: 'frame' }),
        note('t', 400, 50),
      ],
      [edge('s', 't')],
    );
    expect(state().edges[0]).toMatchObject(right);
    drag('frame', { x: 350, y: -350 });
    expect(node('s').position).toEqual({ x: 50, y: 50 });
    expect(node('s').parentId).toBe('frame');
    expect(state().edges[0]).toMatchObject(down);
  });

  it('updates routes for moves inside a manual free frame without a frame-fit command', () => {
    seed(
      [
        note('frame', 0, 0, {
          type: 'frame',
          data: { sizing: 'manual' },
          style: { width: 800, height: 800 },
        }),
        note('s', 100, 100, { parentId: 'frame' }),
        note('t', 500, 100, { parentId: 'frame' }),
      ],
      [edge('s', 't')],
    );
    drag('t', { x: 100, y: 500 });
    expect(node('t').parentId).toBe('frame');
    expect(state().edges[0]).toMatchObject(down);
  });

  it('re-evaluates routes when an unconnected obstacle moves away', () => {
    seed(
      [
        note('s', 0, 0),
        note('t', 300, 0),
        note('blocker', 110, 44, { style: { width: 40, height: 12 } }),
      ],
      [edge('s', 't')],
    );
    expect(state().edges[0]).not.toMatchObject(right);
    drag('blocker', { x: 1000, y: 1000 });
    expect(state().edges[0]).toMatchObject(right);
  });

  it('preserves small-movement hysteresis after re-evaluating a diagonal', () => {
    seed([note('s', 0, 0), note('t', 300, 300)], [edge('s', 't')]);
    const before = state().edges;
    drag('t', { x: 300, y: 301 });
    expect(state().edges).toBe(before);
  });

  it('re-evaluates a multi-node drag together and preserves internal relative routing', () => {
    seed(
      [note('a', 0, 0), note('b', 300, 0), note('fixed', 700, 0)],
      [edge('a', 'b'), edge('b', 'fixed')],
    );
    const internal = state().edges[0];
    start(['a', 'b']);
    for (const dragging of [true, false]) {
      move('a', { x: 400, y: -400 }, dragging);
      move('b', { x: 700, y: -400 }, dragging);
    }
    stop(['a', 'b']);
    expect(state().edges[0]).toBe(internal);
    expect(state().edges[1]).toMatchObject(down);
    state().undo();
    expect(node('a').position).toEqual({ x: 0, y: 0 });
    expect(node('b').position).toEqual({ x: 300, y: 0 });
    expect(state().edges[1]).toMatchObject(right);
    expect(canvasHistoryManager.canUndo).toBe(false);
  });

  it('undoes and redoes position and port changes together in one step', () => {
    seed([note('s', 0, 0), note('t', 300, 0)], [edge('s', 't')]);
    drag('t', { x: 0, y: 300 });
    expect(state().edges[0]).toMatchObject(down);
    state().undo();
    expect(node('t').position).toEqual({ x: 300, y: 0 });
    expect(state().edges[0]).toMatchObject(right);
    expect(canvasHistoryManager.canUndo).toBe(false);
    state().redo();
    expect(node('t').position).toEqual({ x: 0, y: 300 });
    expect(state().edges[0]).toMatchObject(down);
    expect(canvasHistoryManager.canRedo).toBe(false);
  });

  it('does not reroute or retain an undo step for a zero-distance drag', () => {
    seed([note('s', 0, 0), note('t', 300, 0)], [edge('s', 't')]);
    const before = state().edges;
    start(['t']);
    move('t', { x: 0, y: 300 }, true);
    move('t', { x: 300, y: 0 }, false);
    stop(['t']);
    expect(state().edges).toBe(before);
    expect(canvasHistoryManager.canUndo).toBe(false);
  });

  it('leaves routes unchanged when a drag is cancelled', () => {
    seed([note('s', 0, 0), note('t', 300, 0)], [edge('s', 't')]);
    const before = state().edges;
    start(['t']);
    move('t', { x: 0, y: 300 }, true);
    state().cancelActiveNodeDrag();
    expect(node('t').position).toEqual({ x: 300, y: 0 });
    expect(state().edges).toBe(before);
    expect(canvasHistoryManager.canUndo).toBe(false);
  });
});
