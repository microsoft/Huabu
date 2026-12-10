// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  describeStructuredDropZone,
  executeCanvasCommands,
  planStructuredDrag,
  solveStructuredFrameLayout,
} from '@huabu/shared/canvas-engine';

import { resolveGridDrop } from '../../../masonryDrop';
import { resolveUiIntent } from '../../uiIntent';

import type { Node } from '@xyflow/react';

describe('resolveNodeDragStop nodes dragged together into a Grid', () => {
  const size = { width: 120, height: 60 };
  const origin = { x: 1000, y: 0 };

  /** A 2-column Grid of g0…g5 beside two free notes, `a` and `b`. */
  function fixture(free: Record<'a' | 'b', { x: number; y: number }>): Node[] {
    const nodes: Node[] = [
      {
        id: 'grid',
        type: 'frame',
        position: origin,
        data: { layoutMode: 'grid', gridCount: 2, sizing: 'hug' },
        style: { width: 400, height: 400 },
        measured: { width: 400, height: 400 },
      },
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `g${index}`,
        type: 'note',
        parentId: 'grid',
        position: { x: 0, y: 0 },
        data: { frameColumn: index % 2, frameRow: Math.floor(index / 2) },
        style: size,
        measured: size,
      })),
      ...(['a', 'b'] as const).map((id) => ({
        id,
        type: 'note',
        position: free[id],
        data: {},
        style: size,
        measured: size,
      })),
    ];
    const layout = solveStructuredFrameLayout(nodes, 'grid', 'compact');
    if (!layout) throw new Error('Missing fixture layout');
    return nodes.map((node) => ({
      ...node,
      position: layout.childPositions.get(node.id) ?? node.position,
    }));
  }

  function find(nodes: Node[], id: string): Node {
    const node = nodes.find((candidate) => candidate.id === id);
    if (!node) throw new Error(`Missing ${id}`);
    return node;
  }

  /**
   * Drag `a` and `b` together by `grabbed` and release it over the cell
   * `onto` occupies. Returns the commit and the preview before it.
   */
  function drop(nodes: Node[], grabbed: 'a' | 'b', onto: string) {
    const cell = find(nodes, onto).position;
    const from = find(nodes, grabbed).position;
    const delta = {
      x: origin.x + cell.x - from.x,
      y: origin.y + cell.y - from.y,
    };
    const ids = [grabbed, grabbed === 'a' ? 'b' : 'a'];
    const dragged = nodes.map((node) =>
      ids.includes(node.id)
        ? {
            ...node,
            position: {
              x: node.position.x + delta.x,
              y: node.position.y + delta.y,
            },
          }
        : node,
    );
    // The pointer is on the grabbed node, over that cell.
    const pointer = { x: origin.x + cell.x + 20, y: origin.y + cell.y + 20 };
    const framePoint = { x: pointer.x - origin.x, y: pointer.y - origin.y };
    const local = (id: string) => {
      const at = find(dragged, id).position;
      return { id, x: at.x - origin.x, y: at.y - origin.y, ...size };
    };
    const picked = resolveGridDrop(dragged, 'grid', framePoint, {
      allowInsert: false,
    });
    const preview = describeStructuredDropZone(
      dragged,
      'grid',
      framePoint,
      'grid',
      2,
      local(ids[0]),
      {
        target: picked.target,
        rowTarget: picked.rowTarget,
        companions: ids.slice(1).map(local),
      },
    );
    if (!preview) throw new Error('Missing drop preview');

    const resolution = resolveUiIntent(
      {
        type: 'NODE_DRAG_STOP',
        draggedNodeIds: ids,
        pointerFlowPosition: pointer,
        cachedDecisions: new Map(
          ids.map((id) => [id, { unframe: false, enterFrameId: 'grid' }]),
        ),
      },
      { nodes: dragged, edges: [] },
    );
    const committed = executeCanvasCommands(
      { source: 'ui', commands: resolution.commands },
      { nodes: dragged, edges: [], canvasId: 'canvas' },
    ).writeResult.nodes;
    return { committed, preview };
  }

  const cellsOf = (nodes: Node[]) =>
    Object.fromEntries(
      nodes
        .filter((node) => node.parentId === 'grid')
        .map((node) => [
          node.id,
          `${node.data.frameColumn},${node.data.frameRow}`,
        ]),
    );

  function expectPreviewAgreement(
    committed: Node[],
    preview: NonNullable<ReturnType<typeof describeStructuredDropZone>>,
  ) {
    expect(preview.placements?.map((rect) => rect.id).sort()).toEqual([
      'a',
      'b',
    ]);
    for (const rect of [...(preview.placements ?? []), ...preview.reflow]) {
      expect(find(committed, rect.id).position, rect.id).toEqual({
        x: rect.x,
        y: rect.y,
      });
    }
  }

  // The two take consecutive cells, left to right, in the order they stood
  // on the canvas; the row under the pointer makes way for them once.
  const stacked = { a: { x: 0, y: 0 }, b: { x: 0, y: 200 } };
  const sideBySide = { a: { x: 0, y: 0 }, b: { x: 300, y: 0 } };
  const oneNewRow = {
    g0: '0,0',
    g1: '1,0',
    a: '0,1',
    b: '1,1',
    g2: '0,2',
    g3: '1,2',
    g4: '0,3',
    g5: '1,3',
  };

  it.each([
    { name: 'stacked, upper grabbed', free: stacked, grabbed: 'a', onto: 'g2' },
    { name: 'stacked, lower grabbed', free: stacked, grabbed: 'b', onto: 'g3' },
    {
      name: 'side by side, left grabbed',
      free: sideBySide,
      grabbed: 'a',
      onto: 'g2',
    },
    {
      name: 'side by side, right grabbed',
      free: sideBySide,
      grabbed: 'b',
      onto: 'g3',
    },
    // No room to the left of the pointer's cell: the run starts the row.
    {
      name: 'lower grabbed, first column',
      free: stacked,
      grabbed: 'b',
      onto: 'g2',
    },
  ] as const)(
    'lands them side by side in the order they were dragged in ($name)',
    ({ free, grabbed, onto }) => {
      const nodes = fixture(free);
      const { committed, preview } = drop(nodes, grabbed, onto);
      expect(cellsOf(committed)).toEqual(oneNewRow);
      expectPreviewAgreement(committed, preview);
    },
  );

  it('wraps onto the next row from the last column', () => {
    const nodes = fixture(stacked);
    const { committed, preview } = drop(nodes, 'a', 'g3');
    expect(cellsOf(committed)).toEqual({
      g0: '0,0',
      g1: '1,0',
      a: '1,1',
      b: '0,2',
      g2: '0,3',
      g3: '1,3',
      g4: '0,4',
      g5: '1,4',
    });
    expectPreviewAgreement(committed, preview);
  });

  it('gives every node its own cell when the selection is partly in the Grid already', () => {
    const nodes = fixture(stacked);
    // g0 is grabbed and released on its own cell, with `a` and `b` in tow.
    const ids = ['g0', 'a', 'b'];
    const here = { kind: 'into-existing', slot: 0 } as const;
    const { assignment } = planStructuredDrag({
      nodes,
      frameId: 'grid',
      axis: 'grid',
      count: 2,
      dragged: ids.map((id) => ({
        id,
        ...find(nodes, id).position,
        ...size,
      })),
      target: here,
      rowTarget: here,
    });
    // The plan itself, before any layout could repair a cell given twice.
    const planned = [...assignment.tracks].map(
      ([id, column]) => `${column},${assignment.rows.get(id)}`,
    );
    expect(planned).toHaveLength(8);
    expect(new Set(planned).size).toBe(planned.length);
    // The arrivals still land side by side, in order.
    expect(
      ['a', 'b'].map(
        (id) => `${assignment.tracks.get(id)},${assignment.rows.get(id)}`,
      ),
    ).toEqual(['0,0', '1,0']);
  });

  it('keeps the run in order at the last row the Grid can hold', () => {
    // Two columns, twelve rows pinned, two children in row 0. A run released
    // on the last column of row 11 would wrap to row 12, which the solver
    // does not have: it would pull the second node back beside the first,
    // ahead of it.
    const nodes: Node[] = [
      {
        id: 'grid',
        type: 'frame',
        position: origin,
        data: {
          layoutMode: 'grid',
          gridCount: 2,
          gridRowCount: 12,
          sizing: 'hug',
        },
        style: { width: 400, height: 400 },
        measured: { width: 400, height: 400 },
      },
      ...['g0', 'g1'].map((id, column) => ({
        id,
        type: 'note',
        parentId: 'grid',
        position: { x: 0, y: 0 },
        data: { frameColumn: column, frameRow: 0 },
        style: size,
        measured: size,
      })),
      ...(['a', 'b'] as const).map((id, index) => ({
        id,
        type: 'note',
        position: { x: 0, y: index * 200 },
        data: {},
        style: size,
        measured: size,
      })),
    ];
    const { assignment, layout } = planStructuredDrag({
      nodes,
      frameId: 'grid',
      axis: 'grid',
      count: 2,
      dragged: (['a', 'b'] as const).map((id) => ({
        id,
        ...find(nodes, id).position,
        ...size,
      })),
      target: { kind: 'into-existing', slot: 1 },
      rowTarget: { kind: 'into-existing', slot: 11 },
    });
    if (!layout) throw new Error('Missing layout');
    // Reading position, as planned and as the solver lays it out.
    const planned = (id: string) =>
      (assignment.rows.get(id) ?? 0) * 2 + (assignment.tracks.get(id) ?? 0);
    const solved = (id: string) =>
      (layout.rowAssignments?.get(id) ?? 0) * 2 +
      (layout.slotAssignments.get(id) ?? 0);
    expect(planned('b') - planned('a')).toBe(1);
    expect(solved('b') - solved('a')).toBe(1);
    expect(['a', 'b'].map(solved)).toEqual(['a', 'b'].map(planned));
  });
});
