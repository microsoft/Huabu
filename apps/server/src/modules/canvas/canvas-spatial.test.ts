// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Dual-field coordinate contract for the read side (`inspect_nodes` /
 * `get_canvas_outline`): every node reports `position` (parent-local,
 * the raw stored value) and `absolutePosition` (parent-chain-resolved
 * world coordinate). They coincide for root nodes.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildCanvasOutline,
  inspectEdges,
  inspectNodes,
  unsafeLabelPattern,
} from './canvas-spatial.js';
import { getCanvasStore, resetStorageCache } from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

let tmp: string;

interface SeedNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  parentId?: string;
  label: string;
  threadId?: string;
  data?: Record<string, unknown>;
}

function seed(canvasId: string, nodes: SeedNode[]): void {
  getCanvasStore(canvasId).write({
    canvasId,
    title: null,
    version: 1,
    state: {
      nodes: nodes.map((n) => ({
        id: n.id,
        type: n.type,
        position: n.position,
        ...(n.parentId ? { parentId: n.parentId } : {}),
        style: { width: 200, height: 100 },
        measured: { width: 200, height: 100 },
        data: {
          ...n.data,
          label: n.label,
          ...(n.threadId ? { threadId: n.threadId } : {}),
        },
      })),
      edges: [],
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

function byId(result: Awaited<ReturnType<typeof inspectNodes>>): Map<
  string,
  {
    position: { x: number; y: number };
    absolutePosition: { x: number; y: number };
  }
> {
  if ('error' in result) throw new Error(result.error);
  return new Map(
    result.nodes.map((n) => [
      n.id,
      { position: n.position, absolutePosition: n.absolutePosition },
    ]),
  );
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-spatial-'));
  setWorkspacePath(tmp);
});

afterEach(() => {
  resetStorageCache();
  rmSync(tmp, { recursive: true, force: true });
});

describe('inspect_edges line shapes', () => {
  it('filters omitted shapes as bezier while retaining explicit and legacy shapes', async () => {
    const canvasId = 'edge-shapes';
    const base = { source: 'a', target: 'b' };
    getCanvasStore(canvasId).write({
      canvasId,
      title: null,
      version: 1,
      state: {
        nodes: [],
        edges: [
          { ...base, id: 'default' },
          { ...base, id: 'curve', data: { edgeStyle: { lineType: 'bezier' } } },
          { ...base, id: 'step', data: { edgeStyle: { lineType: 'step' } } },
          { ...base, id: 'legacy-step', type: 'smoothstep' },
          { ...base, id: 'legacy-straight', type: 'straight' },
        ],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    for (const [lineType, ids] of [
      ['bezier', ['default', 'curve']],
      ['step', ['step', 'legacy-step']],
      ['straight', ['legacy-straight']],
    ] as const) {
      const result = await inspectEdges(canvasId, { byLineType: lineType });
      if ('error' in result) throw new Error(result.error);
      expect(result.edges.map((edge) => edge.id)).toEqual(ids);
    }
  });
});

describe('inspect_nodes / outline — dual-field coordinates', () => {
  it('exposes persisted reading order and Grid cells without changing stored geometry', async () => {
    seed('layout-read', [
      {
        id: 'masonry',
        type: 'frame',
        position: { x: 0, y: 0 },
        label: 'Column',
        data: {
          layoutMode: 'column',
          gridCount: 1,
          layoutOrder: [['b', 'a']],
        },
      },
      {
        id: 'a',
        type: 'note',
        parentId: 'masonry',
        position: { x: 0, y: 0 },
        label: 'A',
        data: { frameColumn: 0 },
      },
      {
        id: 'b',
        type: 'note',
        parentId: 'masonry',
        position: { x: 0, y: 200 },
        label: 'B',
        data: { frameColumn: 0 },
      },
      {
        id: 'grid',
        type: 'frame',
        position: { x: 500, y: 0 },
        label: 'Grid',
        data: { layoutMode: 'grid', gridCount: 2 },
      },
      {
        id: 'cell',
        type: 'note',
        parentId: 'grid',
        position: { x: 0, y: 0 },
        label: 'Cell',
        data: { frameColumn: 1, frameRow: 0 },
      },
    ]);
    const result = await inspectNodes('layout-read', {
      ids: ['masonry', 'grid', 'b'],
    });
    if ('error' in result) throw new Error(result.error);
    expect(result.nodes.find((node) => node.id === 'masonry')?.layout).toEqual({
      mode: 'column',
      tracks: [['b', 'a']],
    });
    expect(
      result.nodes.find((node) => node.id === 'grid')?.layout,
    ).toMatchObject({ mode: 'grid', cells: [{ nodeId: 'cell', row: 0 }] });
    expect(result.nodes.find((node) => node.id === 'b')?.position).toEqual({
      x: 0,
      y: 200,
    });
  });
  // Root note at (100,100); frame at (1000,500); a direct child at
  // frame-relative (50,60); a nested inner frame at frame-relative
  // (100,100) with a grandchild at inner-relative (10,20).
  const CANVAS = 'c1';
  function seedScene(): void {
    seed(CANVAS, [
      { id: 'root', type: 'note', position: { x: 100, y: 100 }, label: 'Root' },
      {
        id: 'frame',
        type: 'frame',
        position: { x: 1000, y: 500 },
        label: 'Frame',
      },
      {
        id: 'child',
        type: 'note',
        position: { x: 50, y: 60 },
        parentId: 'frame',
        label: 'Child',
      },
      {
        id: 'inner',
        type: 'frame',
        position: { x: 100, y: 100 },
        parentId: 'frame',
        label: 'Inner',
      },
      {
        id: 'grandchild',
        type: 'note',
        position: { x: 10, y: 20 },
        parentId: 'inner',
        label: 'Grandchild',
      },
    ]);
  }

  it('root node reports position == absolutePosition', async () => {
    seedScene();
    const m = byId(await inspectNodes(CANVAS, { ids: ['root'] }));
    expect(m.get('root')).toEqual({
      position: { x: 100, y: 100 },
      absolutePosition: { x: 100, y: 100 },
    });
  });

  it('framed child reports parent-local position and world absolutePosition', async () => {
    seedScene();
    const m = byId(await inspectNodes(CANVAS, { ids: ['child'] }));
    expect(m.get('child')).toEqual({
      // raw stored value = frame-relative
      position: { x: 50, y: 60 },
      // frame (1000,500) + (50,60)
      absolutePosition: { x: 1050, y: 560 },
    });
  });

  it('resolves absolutePosition through a nested frame chain', async () => {
    seedScene();
    const m = byId(await inspectNodes(CANVAS, { ids: ['grandchild'] }));
    expect(m.get('grandchild')).toEqual({
      // raw stored value = relative to inner frame
      position: { x: 10, y: 20 },
      // frame (1000,500) + inner (100,100) + (10,20)
      absolutePosition: { x: 1110, y: 620 },
    });
  });

  it('names the conversations that made or changed a node, when their Agent Node is here', async () => {
    seed(CANVAS, [
      {
        id: 'agent',
        type: 'question',
        position: { x: 0, y: 0 },
        label: 'Agent',
        threadId: 'thread-here',
      },
      {
        id: 'product',
        type: 'note',
        position: { x: 400, y: 0 },
        label: 'Product',
        data: {
          agentSources: [
            { threadId: 'thread-gone', kind: 'update', at: 2 },
            { threadId: 'thread-here', kind: 'create', at: 1 },
          ],
        },
      },
    ]);
    const result = await inspectNodes(CANVAS, { ids: ['agent', 'product'] });
    if ('error' in result) throw new Error(result.error);
    const nodes = new Map(result.nodes.map((node) => [node.id, node]));

    expect(nodes.get('product')?.agentSources).toEqual([
      {
        threadId: 'thread-here',
        kind: 'create',
        at: 1,
        agentNodeId: 'agent',
      },
    ]);
    expect(nodes.get('agent')?.agentSources).toBeUndefined();
  });

  it('get_canvas_outline emits the same dual fields', async () => {
    seedScene();
    const outline = await buildCanvasOutline(CANVAS);
    if (!outline) throw new Error('no outline');
    const child = outline.nodes.find((n) => n.id === 'child');
    expect(child?.position).toEqual({ x: 50, y: 60 });
    expect(child?.absolutePosition).toEqual({ x: 1050, y: 560 });
  });

  it('returns persisted thread associations only for Question nodes', async () => {
    seed(CANVAS, [
      {
        id: 'agent',
        type: 'question',
        position: { x: 0, y: 0 },
        label: 'Agent',
        threadId: 'thread-agent',
      },
      {
        id: 'unbound',
        type: 'question',
        position: { x: 250, y: 0 },
        label: 'Unbound',
      },
      {
        id: 'note',
        type: 'note',
        position: { x: 500, y: 0 },
        label: 'Note',
        threadId: 'thread-invalid',
      },
    ]);

    const first = await inspectNodes(CANVAS, {});
    if ('error' in first) throw new Error(first.error);
    const firstById = new Map(first.nodes.map((node) => [node.id, node]));
    expect(firstById.get('agent')).toMatchObject({
      id: 'agent',
      threadId: 'thread-agent',
    });
    expect(firstById.get('unbound')).not.toHaveProperty('threadId');
    expect(firstById.get('note')).not.toHaveProperty('threadId');

    resetStorageCache();
    const restarted = await inspectNodes(CANVAS, { ids: ['agent'] });
    if ('error' in restarted) throw new Error(restarted.error);
    expect(restarted.nodes[0]).toMatchObject({
      id: 'agent',
      threadId: 'thread-agent',
    });
  });
});

describe('labelPattern safety', () => {
  it.each([
    '(a+)+$',
    '(a|a)*b',
    '(.*)*x',
    '(a{1,5})+',
    '((a+))+',
    '(?:a+)*',
    '(a)\\1',
  ])('refuses %s', (pattern) => {
    expect(unsafeLabelPattern(pattern)).not.toBeNull();
  });

  it.each(['^Draft', 'plan|notes', '\\d{2,3}', '(a)b', '[a-z]+ \\w*'])(
    'allows %s',
    (pattern) => {
      expect(unsafeLabelPattern(pattern)).toBeNull();
    },
  );
});
