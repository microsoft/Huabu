// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { assert, describe, expect, it, vi } from 'vitest';

import {
  autoHeightKey,
  applyDeltas,
  assignNodeZIndices,
  describeFrameLayout,
  seedNodeOrder,
  diffCanvasState,
  executeCanvasCommands,
  solveStructuredFrameLayout,
} from '@huabu/shared/canvas-engine';

import { parseHuabuClipboard } from '@/utils/io/clipboard';

import resolveAddNodes from '../resolveAddNodes';
import resolvePasteClipboard from '../resolvePasteClipboard';

import type { AddNodeInput } from '../../uiIntent';
import type {
  CanvasNodeId,
  CanvasNodeType,
  Point,
  SketchStroke,
} from '@huabu/shared';
import type * as CanvasEngine from '@huabu/shared/canvas-engine';
import type { Node } from '@xyflow/react';

const ui = { nodes: [], edges: [] };

vi.mock('@huabu/shared/canvas-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof CanvasEngine>();
  return {
    ...actual,
    solveStructuredFrameLayout: vi.fn(actual.solveStructuredFrameLayout),
  };
});

describe('resolveAddNodes', () => {
  it('solves each target Grid only once for a batch of cursor-based additions', () => {
    const nodes: Node[] = [
      {
        id: 'node-frame',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { layoutMode: 'grid', gridCount: 2, sizing: 'manual' },
        style: { width: 500, height: 500 },
      },
    ];
    vi.mocked(solveStructuredFrameLayout).mockClear();
    resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: ['node-a', 'node-b', 'node-c'].map((id) => ({
          id: id as CanvasNodeId,
          nodeType: 'note',
          parentId: 'node-frame',
          placementPoint: { x: 30, y: 80 },
        })),
      },
      { nodes, edges: [] },
    );
    expect(solveStructuredFrameLayout).toHaveBeenCalledTimes(1);
  });

  it.each(['note', 'text'] satisfies CanvasNodeType[])(
    'requests editing after explicitly creating one %s node',
    (nodeType) => {
      const resolution = resolveAddNodes(
        {
          type: 'ADD_NODES',
          inputs: [
            {
              id: 'node-new',
              nodeType,
              data: { origin: { type: 'user-created' } },
            },
          ],
        },
        ui,
      );

      expect(resolution.editNodeId).toBe('node-new');
    },
  );

  it('places unpositioned Studio nodes to the right of existing root nodes when viewportCenter is absent', () => {
    const existingNodes: Node[] = [
      {
        id: 'node-existing',
        type: 'note',
        position: { x: 100, y: 120 },
        style: { width: 320, height: 240 },
        data: {},
      },
    ];
    const resolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [
          {
            id: 'node-studio-note',
            nodeType: 'note',
            data: { origin: { type: 'user-created' } },
          },
        ],
      },
      { nodes: existingNodes, edges: [] },
    );

    const committed = executeCanvasCommands(
      { source: 'ui', commands: resolution.commands },
      { nodes: existingNodes, edges: [], canvasId: 'canvas-1' },
    ).writeResult.nodes;
    const added = committed.find((n) => n.id === 'node-studio-note');
    expect(added?.position.x).toBeGreaterThanOrEqual(100 + 320 + 64);
    expect(added?.position.y).toBe(120);
  });

  it('steps repeated Studio root creations to the right even when savedViewportCenter is retained', () => {
    const savedViewportCenter = { x: 900, y: 600 };
    const firstResolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [
          {
            id: 'node-studio-1',
            nodeType: 'note',
            size: { width: 300, height: 180 },
            data: { origin: { type: 'user-created' } },
          },
        ],
      },
      { nodes: [], edges: [], savedViewportCenter },
    );
    const afterFirst = executeCanvasCommands(
      { source: 'ui', commands: firstResolution.commands },
      { nodes: [], edges: [], canvasId: 'canvas-1' },
    ).writeResult.nodes;
    const first = afterFirst.find((n) => n.id === 'node-studio-1');
    expect(first?.position).toEqual({ x: 750, y: 510 });

    const secondResolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [
          {
            id: 'node-studio-2',
            nodeType: 'note',
            size: { width: 300, height: 180 },
            data: { origin: { type: 'user-created' } },
          },
        ],
      },
      { nodes: afterFirst, edges: [], savedViewportCenter },
    );
    const afterSecond = executeCanvasCommands(
      { source: 'ui', commands: secondResolution.commands },
      { nodes: afterFirst, edges: [], canvasId: 'canvas-1' },
    ).writeResult.nodes;
    const second = afterSecond.find((n) => n.id === 'node-studio-2');
    expect(second?.position).toEqual({ x: 750 + 300 + 64, y: 510 });
  });

  it.each(['user-excerpt', 'user-from-chat', 'user-uploaded'] as const)(
    'does not request editing for a note created from %s content',
    (originType) => {
      const resolution = resolveAddNodes(
        {
          type: 'ADD_NODES',
          inputs: [
            {
              id: 'node-new',
              nodeType: 'note',
              data: { origin: { type: originType } },
            },
          ],
        },
        ui,
      );

      expect(resolution.editNodeId).toBeUndefined();
    },
  );

  it('does not request editing for other node types', () => {
    const resolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [{ id: 'node-image', nodeType: 'image' }],
      },
      ui,
    );

    expect(resolution.editNodeId).toBeUndefined();
  });

  it('does not choose an arbitrary editor for a batch', () => {
    const resolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [
          { id: 'node-note', nodeType: 'note' },
          { id: 'node-text', nodeType: 'text' },
        ],
      },
      ui,
    );

    expect(resolution.editNodeId).toBeUndefined();
  });

  it.each([true, false] as const)(
    'preserves selectOnCreate=%s in the resolved command',
    (selectOnCreate) => {
      const resolution = resolveAddNodes(
        {
          type: 'ADD_NODES',
          inputs: [
            {
              id: 'node-question',
              nodeType: 'question',
              selectOnCreate,
            },
          ],
        },
        ui,
      );

      const create = resolution.commands.find(
        (command) => command.type === 'CREATE_NODES',
      );
      expect(create?.type).toBe('CREATE_NODES');
      if (create?.type !== 'CREATE_NODES') return;
      expect(create.nodes[0].selectOnCreate).toBe(selectOnCreate);
    },
  );

  it('leaves selectOnCreate absent when the caller omits it', () => {
    const resolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [{ id: 'node-question', nodeType: 'question' }],
      },
      ui,
    );

    const create = resolution.commands.find(
      (command) => command.type === 'CREATE_NODES',
    );
    expect(create?.type).toBe('CREATE_NODES');
    if (create?.type !== 'CREATE_NODES') return;
    expect(create.nodes[0]).not.toHaveProperty('selectOnCreate');
  });
});

describe.each(
  (['column', 'row'] as const).flatMap((axis) =>
    (['note', 'question'] as const).map((nodeType) => ({ axis, nodeType })),
  ),
)(
  'resolveAddNodes for a $nodeType node in a $axis Frame',
  ({ axis, nodeType }) => {
    const frameId = 'node-frame';
    const field = axis === 'column' ? 'frameColumn' : 'frameRow';
    const along = axis === 'column' ? 'y' : 'x';

    function scene(sizing = 'hug', nested = false): Node[] {
      const nodes: Node[] = [
        ...(nested
          ? [
              {
                id: 'outer',
                type: 'frame',
                position: { x: 300, y: 400 },
                data: { sizing: 'manual' },
                style: { width: 1600, height: 1600 },
              },
            ]
          : []),
        {
          id: frameId,
          type: 'frame',
          ...(nested ? { parentId: 'outer' } : {}),
          position: { x: 100, y: 200 },
          data: { layoutMode: axis, gridCount: 2, sizing },
          style: { width: 800, height: 800 },
        },
        ...['other', 'first', 'middle', 'last'].map((id, index) => ({
          id,
          type: 'note',
          parentId: frameId,
          position: { x: index * 100, y: index * 100 },
          data: { [field]: index === 0 ? 0 : 1, heightMode: 'fixed' },
          style: { width: 120, height: 80 },
        })),
      ];
      const layout = solveStructuredFrameLayout(nodes, frameId, 'compact');
      if (!layout) throw new Error('Missing fixture layout');
      return nodes.map((node) => ({
        ...node,
        position: layout.childPositions.get(node.id) ?? node.position,
      }));
    }

    function createAt(nodes: Node[], point?: Point, explicitParent = false) {
      const before = JSON.stringify(nodes);
      const resolution = resolveAddNodes(
        {
          type: 'ADD_NODES',
          inputs: [
            {
              id: 'node-new',
              nodeType,
              size: { width: 120, height: 80 },
              ...(explicitParent ? { parentId: frameId } : {}),
              ...(point ? { placementPoint: point } : {}),
            },
          ],
        },
        { nodes, edges: [] },
      );
      const committed = executeCanvasCommands(
        { source: 'ui', commands: resolution.commands },
        { nodes, edges: [], canvasId: 'canvas' },
      ).writeResult.nodes;
      expect(JSON.stringify(nodes)).toBe(before);
      return committed;
    }

    it.each(
      ['hug', 'manual'].flatMap((sizing) =>
        [0, 1, 3].map((index) => ({ sizing, index })),
      ),
    )(
      'inserts at position $index in the pointed track ($sizing)',
      ({ sizing, index }) => {
        const nodes = scene(sizing);
        const peers = nodes.filter((node) => node.data[field] === 1);
        const anchor = peers[Math.min(index, peers.length - 1)].position;
        const local = {
          ...anchor,
          [along]: anchor[along] + (index === peers.length ? 100 : -5),
        };
        const committed = createAt(nodes, {
          x: 100 + local.x,
          y: 200 + local.y,
        });
        const added = committed.find((node) => node.id === 'node-new');
        expect(added).toMatchObject({
          parentId: frameId,
          data: { [field]: 1 },
        });
        const expected = peers.map((node) => node.id);
        expected.splice(index, 0, 'node-new');
        expect(
          committed
            .filter(
              (node) => node.parentId === frameId && node.data[field] === 1,
            )
            .sort((a, b) => a.position[along] - b.position[along])
            .map((node) => node.id),
        ).toEqual(expected);
        expect(
          committed.find((node) => node.id === frameId)?.data.gridCount,
        ).toBe(2);
      },
    );

    it.each([false, true])(
      'uses parent-local coordinates in nested Frames (explicit parent: %s)',
      (explicitParent) => {
        const nodes = scene('manual', true);
        const local = nodes.find((node) => node.id === 'middle')?.position;
        if (!local) throw new Error('Missing middle node');
        const point = explicitParent
          ? local
          : { x: 400 + local.x, y: 600 + local.y };
        expect(
          createAt(nodes, point, explicitParent).find(
            (node) => node.id === 'node-new',
          ),
        ).toMatchObject({ parentId: frameId, data: { [field]: 1 } });
      },
    );

    it('keeps automatic track assignment without a placement point', () => {
      expect(
        createAt(scene(), undefined, true).find(
          (node) => node.id === 'node-new',
        ),
      ).toMatchObject({ parentId: frameId, data: { [field]: 0 } });
    });

    it('uses the nearest existing track in a gutter without creating one', () => {
      const nodes = scene();
      const layout = solveStructuredFrameLayout(nodes, frameId, 'compact');
      const column = layout?.columnTracks?.[1];
      const row = layout?.rowTracks?.[1];
      const start = axis === 'column' ? column?.left : row?.top;
      if (start === undefined) throw new Error('Missing second track');
      const local =
        axis === 'column' ? { x: start - 1, y: 100 } : { x: 100, y: start - 1 };
      const committed = createAt(nodes, { x: 100 + local.x, y: 200 + local.y });
      expect(
        committed.find((node) => node.id === 'node-new')?.data[field],
      ).toBe(1);
      expect(
        committed.find((node) => node.id === frameId)?.data.gridCount,
      ).toBe(2);
    });

    it('creates beside the nearer boundary of unequal tracks', () => {
      const dimension = axis === 'column' ? 'width' : 'height';
      const nodes = scene().map((node) =>
        node.id === 'other'
          ? { ...node, style: { ...node.style, [dimension]: 400 } }
          : node,
      );
      const layout = solveStructuredFrameLayout(nodes, frameId);
      const column = layout?.columnTracks?.[0];
      const row = layout?.rowTracks?.[0];
      const end =
        axis === 'column'
          ? column && column.left + column.width
          : row && row.top + row.height;
      if (end === undefined) throw new Error('Missing first track');
      const local =
        axis === 'column' ? { x: end + 1, y: 100 } : { x: 100, y: end + 1 };
      const committed = createAt(nodes, { x: 100 + local.x, y: 200 + local.y });
      expect(committed.find((node) => node.id === 'node-new')).toMatchObject({
        parentId: frameId,
        data: { [field]: 0 },
      });
    });
  },
);

describe('resolveAddNodes in a Grid Frame', () => {
  function scene(sizing = 'manual'): Node[] {
    const nodes: Node[] = [
      {
        id: 'node-grid',
        type: 'frame',
        position: { x: 100, y: 200 },
        data: { layoutMode: 'grid', gridCount: 3, sizing },
        style: { width: 800, height: 800 },
      },
      ...[
        [0, 0],
        [1, 0],
        [2, 0],
        [0, 1],
        [1, 1],
        [2, 1],
        [0, 2],
        [1, 2],
        [2, 2],
        [0, 3],
        [0, 4],
      ].map(([frameColumn, frameRow], index) => ({
        id: `node-cell-${index}`,
        type: frameColumn === 2 ? 'question' : 'note',
        parentId: 'node-grid',
        position: { x: 0, y: 0 },
        data: { frameColumn, frameRow, heightMode: 'fixed' },
        style: { width: 120, height: 80 },
      })),
    ];
    const layout = solveStructuredFrameLayout(nodes, 'node-grid');
    if (!layout) throw new Error('Missing fixture layout');
    return nodes.map((node) => ({
      ...node,
      position: layout.childPositions.get(node.id) ?? node.position,
    }));
  }

  function createAt(nodes: Node[], inputs: AddNodeInput[]) {
    const before = JSON.stringify(nodes);
    const resolution = resolveAddNodes(
      { type: 'ADD_NODES', inputs },
      { nodes, edges: [] },
    );
    const result = executeCanvasCommands(
      { source: 'ui', commands: resolution.commands },
      { nodes, edges: [], canvasId: 'canvas' },
    );
    expect(result.commandResults.every((command) => command.applied)).toBe(
      true,
    );
    expect(JSON.stringify(nodes)).toBe(before);
    return result.writeResult.nodes;
  }

  it.each(['note', 'question'] as const)(
    'creates a %s in the empty cell below the third column',
    (nodeType) => {
      const nodes = scene();
      const thirdColumn = nodes.find((node) => node.id === 'node-cell-8');
      const fourthRow = nodes.find((node) => node.id === 'node-cell-9');
      assert(thirdColumn && fourthRow);
      const committed = createAt(nodes, [
        {
          id: 'node-new',
          nodeType,
          size: { width: 120, height: 80 },
          placementPoint: {
            x: 100 + thirdColumn.position.x + 20,
            y: 200 + fourthRow.position.y + 20,
          },
        },
      ]);
      expect(committed.find((node) => node.id === 'node-new')).toMatchObject({
        parentId: 'node-grid',
        data: { frameColumn: 2, frameRow: 3 },
      });
      for (const existing of nodes.filter((node) => node.parentId)) {
        expect(
          committed.find((node) => node.id === existing.id)?.data,
        ).toMatchObject(existing.data);
      }
    },
  );

  it.each(['hug', 'manual'])(
    'inserts a row when creating in an occupied cell (%s)',
    (sizing) => {
      const nodes = scene(sizing);
      const target = nodes.find((node) => node.id === 'node-cell-5');
      assert(target);
      const committed = createAt(nodes, [
        {
          id: 'node-new',
          nodeType: 'question',
          placementPoint: {
            x: 100 + target.position.x + 20,
            y: 200 + target.position.y + 20,
          },
        },
      ]);
      expect(
        committed.find((node) => node.id === 'node-new')?.data,
      ).toMatchObject({ frameColumn: 2, frameRow: 1 });
      for (const existing of nodes.filter((node) => node.parentId)) {
        const row = existing.data.frameRow as number;
        expect(
          committed.find((node) => node.id === existing.id)?.data,
        ).toMatchObject({
          frameColumn: existing.data.frameColumn,
          frameRow: row >= 1 ? row + 1 : row,
        });
      }
    },
  );

  it.each(
    ['hug', 'manual'].flatMap((sizing) =>
      [false, true].flatMap((occupied) =>
        [80, 360].flatMap((height) =>
          [0, 1, 50, 99, 100].map((percentage) => ({
            sizing,
            occupied,
            height,
            percentage,
          })),
        ),
      ),
    ),
  )(
    'keeps the second row at $percentage% (height $height, occupied $occupied, $sizing)',
    ({ sizing, occupied, height, percentage }) => {
      const nodes = scene(sizing)
        .filter((node) => occupied || node.id !== 'node-cell-5')
        .map((node) =>
          node.data.frameRow === 1
            ? { ...node, style: { ...node.style, height } }
            : node,
        );
      const layout = solveStructuredFrameLayout(nodes, 'node-grid');
      const row = layout?.rowTracks?.[1];
      const column = layout?.columnTracks?.[2];
      assert(row && column);
      const y = row.top + (row.height * percentage) / 100;
      const committed = createAt(nodes, [
        {
          id: 'node-new',
          nodeType: 'question',
          parentId: 'node-grid',
          placementPoint: { x: column.left + 20, y },
        },
      ]);
      expect(
        committed.find((node) => node.id === 'node-new')?.data,
      ).toMatchObject({ frameColumn: 2, frameRow: 1 });
      for (const existing of nodes.filter((node) => node.parentId)) {
        const priorRow = existing.data.frameRow as number;
        expect(
          committed.find((node) => node.id === existing.id)?.data,
        ).toMatchObject({
          frameColumn: existing.data.frameColumn,
          frameRow: occupied && priorRow >= 1 ? priorRow + 1 : priorRow,
        });
      }
    },
  );

  it.each(['gap', 'top', 'bottom'] as const)(
    'targets a row %s without adding a column',
    (location) => {
      const nodes = scene();
      const layout = solveStructuredFrameLayout(nodes, 'node-grid');
      const column = layout?.columnTracks?.[2];
      const row =
        layout?.rowTracks?.[
          location === 'gap' ? 3 : location === 'top' ? 0 : 4
        ];
      assert(column && row);
      const committed = createAt(nodes, [
        {
          id: 'node-new',
          nodeType: 'question',
          placementPoint: {
            x: 100 + column.left - 1,
            y:
              200 +
              (location === 'bottom' ? row.top + row.height + 30 : row.top - 5),
          },
        },
      ]);
      expect(
        committed.find((node) => node.id === 'node-new')?.data,
      ).toMatchObject({
        frameColumn: 2,
        frameRow: location === 'gap' ? 3 : location === 'top' ? 0 : 5,
      });
      for (const existing of nodes.filter((node) => node.parentId)) {
        expect(
          committed.find((node) => node.id === existing.id)?.data,
        ).toMatchObject({
          frameColumn: existing.data.frameColumn,
          frameRow:
            (existing.data.frameRow as number) + (location === 'top' ? 1 : 0),
        });
      }
      expect(
        committed.find((node) => node.id === 'node-grid')?.data.gridCount,
      ).toBe(3);
    },
  );

  it.each([false, true])(
    'uses nested Frame coordinates (explicit parent: %s)',
    (explicitParent) => {
      const nodes: Node[] = [
        {
          id: 'node-outer',
          type: 'frame',
          position: { x: 300, y: 400 },
          data: { sizing: 'manual' },
          style: { width: 1600, height: 1600 },
        },
        ...scene().map((node) =>
          node.id === 'node-grid' ? { ...node, parentId: 'node-outer' } : node,
        ),
      ];
      const column = nodes.find((node) => node.id === 'node-cell-8');
      const row = nodes.find((node) => node.id === 'node-cell-9');
      assert(column && row);
      const committed = createAt(nodes, [
        {
          id: 'node-new',
          nodeType: 'question',
          ...(explicitParent ? { parentId: 'node-grid' } : {}),
          placementPoint: {
            x: column.position.x + 20 + (explicitParent ? 0 : 400),
            y: row.position.y + 20 + (explicitParent ? 0 : 600),
          },
        },
      ]);
      expect(committed.find((node) => node.id === 'node-new')).toMatchObject({
        parentId: 'node-grid',
        data: { frameColumn: 2, frameRow: 3 },
      });
    },
  );

  it('plans a batch together without colliding cells', () => {
    const nodes = scene();
    const column = nodes.find((node) => node.id === 'node-cell-8');
    const row = nodes.find((node) => node.id === 'node-cell-9');
    assert(column && row);
    const committed = createAt(
      nodes,
      ['node-first', 'node-second'].map((id) => ({
        id: id as CanvasNodeId,
        nodeType: 'question',
        placementPoint: {
          x: 100 + column.position.x + 20,
          y: 200 + row.position.y + 20,
        },
      })),
    );
    expect(
      committed.find((node) => node.id === 'node-first')?.data,
    ).toMatchObject({ frameColumn: 2, frameRow: 4 });
    expect(
      committed.find((node) => node.id === 'node-second')?.data,
    ).toMatchObject({ frameColumn: 2, frameRow: 3 });
    const cells = committed
      .filter((node) => node.parentId === 'node-grid')
      .map((node) => `${node.data.frameColumn}:${node.data.frameRow}`);
    expect(new Set(cells).size).toBe(cells.length);
  });

  it('honors every leading-row insertion in a batch targeting empty columns', () => {
    const nodes = scene().filter(
      (node) => node.id !== 'node-cell-0' && node.id !== 'node-cell-1',
    );
    const layout = solveStructuredFrameLayout(nodes, 'node-grid');
    const row = layout?.rowTracks?.[0];
    const columns = layout?.columnTracks;
    assert(row && columns);
    const committed = createAt(
      nodes,
      [0, 1].map((column) => ({
        id: `node-new-${column}` as CanvasNodeId,
        nodeType: 'question' as const,
        parentId: 'node-grid' as CanvasNodeId,
        placementPoint: { x: columns[column].left + 20, y: row.top - 5 },
      })),
    );
    expect(
      committed.find((node) => node.id === 'node-new-0')?.data,
    ).toMatchObject({ frameColumn: 0, frameRow: 1 });
    expect(
      committed.find((node) => node.id === 'node-new-1')?.data,
    ).toMatchObject({ frameColumn: 1, frameRow: 0 });
    for (const existing of nodes.filter((node) => node.parentId)) {
      expect(
        committed.find((node) => node.id === existing.id)?.data,
      ).toMatchObject({
        frameColumn: existing.data.frameColumn,
        frameRow: (existing.data.frameRow as number) + 2,
      });
    }
  });

  it('creates in a sparse Grid without redistributing existing children into its empty column', () => {
    const nodes = scene().filter((node) =>
      ['node-grid', 'node-cell-0', 'node-cell-8'].includes(node.id),
    );
    const layout = solveStructuredFrameLayout(nodes, 'node-grid');
    const column = layout?.columnTracks?.[2];
    const row = layout?.rowTracks?.[0];
    assert(column && row);
    const committed = createAt(nodes, [
      {
        id: 'node-new',
        nodeType: 'question',
        parentId: 'node-grid',
        placementPoint: { x: column.left + 20, y: row.top + 10 },
      },
    ]);
    expect(
      committed.find((node) => node.id === 'node-new')?.data,
    ).toMatchObject({ frameColumn: 2, frameRow: 0 });
    for (const existing of nodes.filter((node) => node.parentId)) {
      expect(
        committed.find((node) => node.id === existing.id)?.data,
      ).toMatchObject(existing.data);
    }
  });

  it('keeps automatic placement when no point is supplied', () => {
    const nodes = scene();
    const resolution = resolveAddNodes(
      {
        type: 'ADD_NODES',
        inputs: [
          {
            id: 'node-new',
            nodeType: 'question',
            parentId: 'node-grid',
          },
        ],
      },
      { nodes, edges: [] },
    );
    expect(resolution.commands.map((command) => command.type)).toEqual([
      'CREATE_NODES',
    ]);
  });
});

describe('resolvePasteClipboard', () => {
  it('preserves nested sibling paint order through ID remapping, insertion and replay', () => {
    const source: Node[] = [
      {
        id: 'outer',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'outer', sizing: 'manual' },
      },
      {
        id: 'nested',
        type: 'frame',
        parentId: 'outer',
        position: { x: 20, y: 80 },
        data: { label: 'nested', sizing: 'manual' },
      },
      {
        id: 'leaf',
        type: 'note',
        parentId: 'nested',
        position: { x: 20, y: 80 },
        data: { label: 'leaf' },
      },
      {
        id: 'sibling',
        type: 'note',
        parentId: 'outer',
        position: { x: 20, y: 300 },
        data: { label: 'sibling' },
      },
      {
        id: 'root',
        type: 'note',
        position: { x: 800, y: 0 },
        data: { label: 'root' },
      },
    ];
    source[0].data.layoutMode = 'column';
    source[0].data.layoutOrder = [['sibling', 'nested']];
    source[1].data.frameColumn = 0;
    source[3].data.frameColumn = 0;
    const originalOrder = [...assignNodeZIndices(source).keys()];
    // The page copies nodes as it holds them: each child with its own keys.
    const copied = seedNodeOrder(source);
    const resolution = resolvePasteClipboard(
      { type: 'PASTE_CLIPBOARD', clipboardNodes: copied, clipboardEdges: [] },
      ui,
    );
    const output = executeCanvasCommands(
      { commands: resolution.commands, source: 'ui' },
      { ...ui, canvasId: 'paste-order' },
    ).writeResult;
    expect(output.nodes.every((n) => !originalOrder.includes(n.id))).toBe(true);
    const labels = new Map(output.nodes.map((n) => [n.id, n.data.label]));
    const outer = output.nodes.find((n) => n.data.label === 'outer');
    expect(outer?.data).not.toHaveProperty('layoutOrder');
    const described = describeFrameLayout(output.nodes, outer?.id ?? '');
    const order = described && 'tracks' in described ? described.tracks : [];
    expect(order.map((track) => track.map((id) => labels.get(id)))).toEqual([
      ['sibling', 'nested'],
    ]);
    expect(
      [...assignNodeZIndices(output.nodes).keys()].map((id) => labels.get(id)),
    ).toEqual(originalOrder);
    // Paint order travels in the node rows, as each node's key.
    const deltas = diffCanvasState(ui, output);
    const replayed = applyDeltas(ui, JSON.parse(JSON.stringify(deltas)));
    expect(replayed.nodes).toEqual(output.nodes);
    expect(replayed.edges).toEqual(output.edges);
  });
  it.each([
    {
      name: 'legacy auto',
      height: undefined,
      heightMode: undefined,
      expected: 52,
      mode: 'auto',
    },
    {
      name: 'legacy fixed',
      height: 172,
      heightMode: undefined,
      expected: 172,
      mode: 'fixed',
    },
    {
      name: 'explicit auto',
      height: 388,
      heightMode: 'auto',
      expected: 388,
      mode: 'auto',
    },
    {
      name: 'explicit fixed',
      height: 224,
      heightMode: 'fixed',
      expected: 224,
      mode: 'fixed',
    },
  ] as const)(
    'preserves $name ownership when pasting serialized Notes',
    ({ height, heightMode, expected, mode }) => {
      const source: Node = {
        id: 'source',
        type: 'note',
        position: { x: 0, y: 0 },
        style: { width: 560, ...(height === undefined ? {} : { height }) },
        data: {
          content: 'Copied content',
          ...(heightMode ? { heightMode } : {}),
        },
      };
      const clipboard = parseHuabuClipboard(
        JSON.stringify({ __huabu_nodes__: [source] }),
      );
      if (!clipboard) throw new Error('Invalid clipboard fixture');
      const before = JSON.stringify(clipboard.nodes);
      const resolution = resolvePasteClipboard(
        {
          type: 'PASTE_CLIPBOARD',
          clipboardNodes: clipboard.nodes as Node[],
        },
        ui,
      );
      const nodes = executeCanvasCommands(
        { source: 'ui', commands: resolution.commands },
        { ...ui, canvasId: 'canvas' },
      ).writeResult.nodes;
      const note = nodes[0];
      expect(note.id).not.toBe(source.id);
      expect(note.data.heightMode).toBe(mode);
      expect(note.style).toMatchObject({ width: 560, height: expected });
      const measured = executeCanvasCommands(
        {
          source: 'system',
          commands: [
            {
              type: 'APPLY_MEASURED_HEIGHT',
              items: [
                {
                  nodeId: note.id as CanvasNodeId,
                  intrinsicHeight: 420,
                  measuredFor: autoHeightKey(note),
                },
              ],
            },
          ],
        },
        { nodes, edges: [], canvasId: 'canvas' },
      ).writeResult.nodes[0];
      expect(measured.style?.height).toBe(mode === 'auto' ? 424 : expected);
      expect(JSON.stringify(clipboard.nodes)).toBe(before);
    },
  );

  it('rebases surviving children before paste placement and drops incident edges', () => {
    const nodes: Node[] = [
      { id: 'old', type: 'canvasRef', position: { x: 100, y: 200 }, data: {} },
      {
        id: 'nested',
        type: 'frameRef',
        parentId: 'old',
        position: { x: 20, y: 30 },
        data: {},
      },
      {
        id: 'kept',
        type: 'frame',
        parentId: 'nested',
        position: { x: 5, y: 6 },
        data: { label: 'Frame' },
      },
      {
        id: 'child',
        type: 'note',
        parentId: 'kept',
        position: { x: 7, y: 8 },
        data: { label: 'Note' },
      },
      {
        id: 'preview',
        type: 'spacePreview',
        position: { x: 500, y: 600 },
        data: { targetCanvasId: 'canvas-target' },
      },
    ];
    const before = JSON.stringify(nodes);
    const resolution = resolvePasteClipboard(
      {
        type: 'PASTE_CLIPBOARD',
        clipboardNodes: nodes,
        clipboardEdges: [
          { id: 'removed', source: 'old', target: 'kept' },
          { id: 'kept-edge', source: 'child', target: 'preview' },
        ],
      },
      ui,
    );
    const create = resolution.commands.find(
      (command) => command.type === 'CREATE_NODES',
    )!;
    const connect = resolution.commands.find(
      (command) => command.type === 'CONNECT_NODES',
    )!;
    expect(create.nodes.map((node) => node.nodeType)).toEqual([
      'frame',
      'note',
      'spacePreview',
    ]);
    expect(create.nodes[0]).toMatchObject({ position: { x: 165, y: 276 } });
    expect(create.nodes[0]).not.toHaveProperty('parentId');
    expect(create.nodes[1]).toMatchObject({
      parentId: create.nodes[0].id,
      position: { x: 7, y: 8 },
    });
    expect(create.nodes[2].data).toMatchObject({
      targetCanvasId: 'canvas-target',
    });
    expect(connect.edges).toHaveLength(1);
    expect(connect.edges[0]).toMatchObject({
      source: create.nodes[1].id,
      target: create.nodes[2].id,
    });
    expect(JSON.stringify(nodes)).toBe(before);
  });

  it.each(['canvasRef', 'nodeRef', 'frameRef'])(
    'does not paste %s reference nodes',
    (type) => {
      const source = {
        id: 'node-ref-source',
        type,
        position: { x: 0, y: 0 },
        data: {
          type,
          target: { canvasId: 'canvas-source', nodeId: 'node-source' },
        },
      } as unknown as Node;
      const resolution = resolvePasteClipboard(
        {
          type: 'PASTE_CLIPBOARD',
          clipboardNodes: [source],
          clipboardEdges: [],
        },
        { nodes: [source], edges: [] },
      );
      expect(resolution.commands).toEqual([]);
    },
  );

  it('assigns fresh ids to pasted sketch strokes', () => {
    const source = {
      id: 'sketch-source',
      type: 'sketch',
      position: { x: 0, y: 0 },
      data: {
        type: 'sketch',
        strokes: [
          {
            id: 'stroke-source',
            points: [[0, 0]],
            color: '#000',
            size: 4,
            createdAt: 0,
          },
        ],
      },
    } as unknown as Node;

    const resolution = resolvePasteClipboard(
      {
        type: 'PASTE_CLIPBOARD',
        clipboardNodes: [source],
        clipboardEdges: [],
      },
      { nodes: [source], edges: [] },
    );

    const create = resolution.commands.find(
      (command) => command.type === 'CREATE_NODES',
    );
    expect(create?.type).toBe('CREATE_NODES');
    if (create?.type !== 'CREATE_NODES') return;
    const strokes = (create.nodes[0].data as { strokes: SketchStroke[] })
      .strokes;
    expect(strokes).toHaveLength(1);
    expect(strokes[0].id).not.toBe('stroke-source');
    expect(strokes[0].points).toEqual([[0, 0]]);
    expect((source.data as { strokes: SketchStroke[] }).strokes[0].id).toBe(
      'stroke-source',
    );
  });
});
