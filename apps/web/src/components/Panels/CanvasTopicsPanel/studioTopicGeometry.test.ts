// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

import {
  computeTopicClusters,
  findClusters,
  rectEdgeDistance,
  type Rect,
} from '@huabu/shared';

import {
  compareTopicPositions,
  readTopicRects,
  StudioTopicProximity,
} from './studioTopicGeometry';
import { buildStudioTopicRows } from './studioTopicRows';

import type { Node } from '@xyflow/react';

const rect = (x: number, y = 0): Rect => ({ x, y, width: 100, height: 100 });

describe('Studio Topic geometry and occurrences', () => {
  it('uses a strict 400-unit edge gap and updates both old and new neighbors', () => {
    const index = new StudioTopicProximity();
    const initial = new Map([
      ['a', rect(0)],
      ['b', rect(499)],
      ['c', rect(2000)],
    ]);
    expect(index.update(initial)).toEqual([
      { kind: 'affinity', source: 'a', target: 'b' },
    ]);
    expect(index.update(new Map([...initial, ['b', rect(500)]]))).toEqual([]);
    expect(index.update(new Map([...initial, ['b', rect(1601)]]))).toEqual([
      { kind: 'affinity', source: 'b', target: 'c' },
    ]);
    expect(
      index.update(
        new Map([
          ['a', rect(0)],
          ['b', rect(1601)],
        ]),
      ),
    ).toEqual([]);
  });

  it('only checks local candidates when one of 10,000 sparse nodes moves', () => {
    const index = new StudioTopicProximity();
    const nodes = new Map(
      Array.from(
        { length: 10_000 },
        (_, i) => [`n-${i}`, rect(i * 2000)] as const,
      ),
    );
    const distance = vi.fn(rectEdgeDistance);
    const initial = index.update(nodes, distance);
    expect(distance).not.toHaveBeenCalled();
    expect(index.update(new Map(nodes), distance)).toBe(initial);
    const moved = new Map(nodes);
    moved.set('n-1', rect(300));
    expect(index.update(moved, distance)).toHaveLength(1);
    expect(distance.mock.calls.length).toBeLessThanOrEqual(2);
    distance.mockClear();
    const settled = index.update(
      new Map([...moved, ['n-1', rect(301)]]),
      distance,
    );
    expect(settled).toBe(index.update(moved, distance));
    expect(distance.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('bounds cell enumeration for oversized content without losing neighbors', () => {
    const index = new StudioTopicProximity();
    expect(
      index.update(
        new Map([
          ['large', { ...rect(0), width: 1_000_000, height: 1_000_000 }],
          ['small', rect(1_000_100)],
        ]),
      ),
    ).toHaveLength(1);
  });

  it('represents dense groups sparsely and splits/merges bridge components correctly', () => {
    const index = new StudioTopicProximity();
    const distance = vi.fn(rectEdgeDistance);
    const dense = new Map(
      Array.from({ length: 1000 }, (_, i) => [`n-${i}`, rect(0)] as const),
    );
    expect(index.update(dense, distance)).toHaveLength(999);
    expect(distance).toHaveBeenCalledTimes(999);
    const chain = new Map([
      ['a', rect(0)],
      ['b', rect(450)],
      ['c', rect(900)],
    ]);
    expect(index.update(chain)).toHaveLength(2);
    expect(index.update(new Map([...chain, ['b', rect(3000)]]))).toHaveLength(
      0,
    );
    expect(index.update(chain)).toHaveLength(2);
    expect(
      index.update(
        new Map([
          ['a', rect(0)],
          ['c', rect(900)],
        ]),
      ),
    ).toHaveLength(0);
  });

  it('matches full pairwise connectivity after repeated local moves, insertions and deletions', () => {
    const index = new StudioTopicProximity();
    const rectangles = new Map(
      Array.from(
        { length: 60 },
        (_, i) =>
          [`n-${i}`, rect((i % 10) * 650, Math.floor(i / 10) * 650)] as const,
      ),
    );
    const normalize = (groups: string[][]) =>
      groups.map((group) => group.slice().sort().join(',')).sort();
    for (let step = 0; step < 30; step += 1) {
      if (step % 4 === 0) rectangles.delete(`n-${step}`);
      else
        rectangles.set(
          `n-${step}`,
          rect((step % 7) * 310 - 600, (step % 5) * 310),
        );
      const virtualRelations = index.update(new Map(rectangles));
      const result = computeTopicClusters(
        [...rectangles.keys()].map((id) => ({ id, type: 'note', data: {} })),
        [],
        { virtualRelations },
      );
      const reference = findClusters(
        [...rectangles].map(([id, bounds]) => ({ id, rect: bounds })),
        400,
      );
      expect(
        normalize([
          ...result.clusters.map((cluster) => cluster.nodeIds),
          ...result.unclusteredNodeIds.map((id) => [id]),
        ]),
      ).toEqual(
        normalize(reference.map((group) => group.map((node) => node.id))),
      );
    }
  });

  it('yields large work before publishing and can discard superseded calculations atomically', () => {
    const index = new StudioTopicProximity();
    const initial = new Map([
      ['a', rect(0)],
      ['b', rect(200)],
    ]);
    const before = index.update(initial);
    const large = new Map(
      Array.from({ length: 1000 }, (_, i) => [`n-${i}`, rect(0)] as const),
    );
    const pending = index.updateSteps(large);
    expect(pending.next().done).toBe(false);
    pending.return([]);
    expect(index.update(initial)).toBe(before);
  });

  it('resolves nested coordinates and excludes instruction descendants and owned PDF notes from proximity', () => {
    const nodes: Node[] = [
      { id: 'frame', type: 'frame', position: { x: 1000, y: 2000 }, data: {} },
      { id: 'agent', type: 'question', position: { x: 0, y: 0 }, data: {} },
      {
        id: 'upper',
        type: 'note',
        parentId: 'frame',
        position: { x: 20, y: -1900 },
        data: {},
      },
      { id: 'lower', type: 'note', position: { x: 0, y: 200 }, data: {} },
      {
        id: 'prompt',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'prompt: shared', labelSource: 'user' },
      },
      {
        id: 'instruction',
        type: 'note',
        parentId: 'prompt',
        position: { x: 0, y: 0 },
        data: {},
      },
      {
        id: 'pdf',
        type: 'pdf',
        position: { x: 0, y: 0 },
        data: { noteNodeId: 'owned' },
      },
      { id: 'owned', type: 'note', position: { x: 0, y: 0 }, data: {} },
    ];
    const geometry = readTopicRects(nodes);
    expect(geometry.rects.get('upper')).toMatchObject({ x: 1020, y: 100 });
    expect([...geometry.proximityRects.keys()]).toEqual([
      'agent',
      'upper',
      'lower',
      'pdf',
    ]);
    expect(
      compareTopicPositions(geometry.rects, 'upper', 'lower'),
    ).toBeLessThan(0);
    const rows = buildStudioTopicRows({
      canvasId: 'space',
      sectionId: 'topic',
      nodeIds: ['agent', 'lower', 'upper'],
      nodeById: new Map(nodes.map((node) => [node.id, node])),
      attachmentsByAgent: new Map([['agent', ['lower', 'upper']]]),
      geometry: { rects: geometry.rects, affinities: [] },
      depth: 2,
      isCollapsed: () => false,
    });
    expect(rows.map((row) => row.nodeId)).toEqual(['agent', 'upper', 'lower']);
    expect(rows[1].parentId).toBe(rows[0].id);
  });

  it('keeps shared occurrences distinct and filtered-out Agent attachments accessible', () => {
    const nodes: Node[] = ['a', 'b', 'n'].map((id) => ({
      id,
      type: id === 'n' ? 'note' : 'question',
      position: { x: 0, y: 0 },
      data: {},
    }));
    const options = {
      canvasId: 'space',
      sectionId: 'topic',
      nodeById: new Map(nodes.map((node) => [node.id, node])),
      attachmentsByAgent: new Map([
        ['a', ['n']],
        ['b', ['n']],
      ]),
      depth: 2,
      isCollapsed: (id: string) => id === 'a',
    };
    const expanded = buildStudioTopicRows({
      ...options,
      nodeIds: ['a', 'b', 'n'],
      isCollapsed: () => false,
    });
    expect(expanded.map((row) => row.nodeId)).toEqual(['a', 'n', 'b', 'n']);
    expect(new Set(expanded.map((row) => row.id)).size).toBe(4);
    expect(
      buildStudioTopicRows({ ...options, nodeIds: ['a', 'b', 'n'] }).map(
        (row) => row.nodeId,
      ),
    ).toEqual(['a', 'b', 'n']);
    expect(
      buildStudioTopicRows({ ...options, nodeIds: ['n'] }).map(
        (row) => row.nodeId,
      ),
    ).toEqual(['n']);
  });
});
