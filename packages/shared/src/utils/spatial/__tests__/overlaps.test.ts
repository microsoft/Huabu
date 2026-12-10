// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  NODE_OVERLAP_MAX_NODES,
  NODE_OVERLAP_MAX_PER_NODE,
  findNodeOverlaps,
} from '../overlaps.js';

import type { SpatialNode } from '../proximity.js';

function node(
  id: string,
  x: number,
  y: number,
  extra: Partial<SpatialNode> & { width?: number; height?: number } = {},
): SpatialNode {
  const { width = 100, height = 100, ...rest } = extra;
  return { id, rect: { x, y, width, height }, ...rest };
}

describe('findNodeOverlaps', () => {
  it('lists the nodes a placed node covers, with labels', () => {
    const report = findNodeOverlaps(
      [
        node('new', 50, 50, { label: 'Screenshot' }),
        node('old', 0, 0, { label: 'Diagram' }),
        node('far', 500, 500),
      ],
      new Set(['new']),
    );

    expect(report).toEqual({
      overlaps: [
        {
          nodeId: 'new',
          label: 'Screenshot',
          overlaps: [{ nodeId: 'old', label: 'Diagram' }],
        },
      ],
      truncated: false,
    });
  });

  it('reports nothing when the placed node is clear', () => {
    expect(
      findNodeOverlaps(
        [node('new', 150, 0), node('old', 0, 0)],
        new Set(['new']),
      ),
    ).toEqual({ overlaps: [], truncated: false });
  });

  it('treats sub-pixel intersection and shared edges as contact', () => {
    const report = findNodeOverlaps(
      [node('new', 99.5, 0), node('old', 0, 0), node('below', 0, 100)],
      new Set(['new', 'below']),
    );

    expect(report.overlaps).toEqual([]);
  });

  it('leaves alone a stack the writer did not touch', () => {
    const report = findNodeOverlaps(
      [node('a', 0, 0), node('b', 10, 10), node('new', 500, 500)],
      new Set(['new']),
    );

    expect(report.overlaps).toEqual([]);
  });

  it('lists a pair of placed nodes once', () => {
    const report = findNodeOverlaps(
      [node('a', 0, 0), node('b', 10, 10)],
      new Set(['a', 'b']),
    );

    expect(report.overlaps).toEqual([
      { nodeId: 'a', overlaps: [{ nodeId: 'b' }] },
    ]);
  });

  it('does not compare a Frame with its own children', () => {
    const report = findNodeOverlaps(
      [
        node('frame', 0, 0, { type: 'frame', width: 400, height: 400 }),
        node('child', 20, 80, { parentId: 'frame' }),
      ],
      new Set(['frame', 'child']),
    );

    expect(report.overlaps).toEqual([]);
  });

  it('reports a node lying across a Frame it does not belong to', () => {
    const report = findNodeOverlaps(
      [
        node('frame', 0, 0, { type: 'frame', width: 400, height: 400 }),
        node('child', 20, 80, { parentId: 'frame' }),
        node('new', 350, 350),
      ],
      new Set(['new']),
    );

    expect(report.overlaps).toEqual([
      { nodeId: 'new', overlaps: [{ nodeId: 'frame' }] },
    ]);
  });

  it('compares children of one Frame with each other', () => {
    const report = findNodeOverlaps(
      [
        node('a', 20, 80, { parentId: 'frame' }),
        node('b', 60, 120, { parentId: 'frame' }),
        node('c', 60, 120, { parentId: 'other' }),
      ],
      new Set(['b']),
    );

    expect(report.overlaps).toEqual([
      { nodeId: 'b', overlaps: [{ nodeId: 'a' }] },
    ]);
  });

  it('ignores ink in both directions', () => {
    const nodes = [node('note', 0, 0), node('ink', 10, 10, { type: 'sketch' })];

    expect(findNodeOverlaps(nodes, new Set(['note'])).overlaps).toEqual([]);
    expect(findNodeOverlaps(nodes, new Set(['ink'])).overlaps).toEqual([]);
  });

  it('caps the nodes listed for one placed node', () => {
    const covered = Array.from(
      { length: NODE_OVERLAP_MAX_PER_NODE + 2 },
      (_, i) => node(`old-${i}`, 10, 10),
    );
    const report = findNodeOverlaps(
      [node('new', 0, 0), ...covered],
      new Set(['new']),
    );

    expect(report.overlaps[0]?.overlaps).toHaveLength(
      NODE_OVERLAP_MAX_PER_NODE,
    );
    expect(report.truncated).toBe(true);
  });

  it('caps the placed nodes reported', () => {
    const pairs = Array.from({ length: NODE_OVERLAP_MAX_NODES + 1 }, (_, i) => [
      node(`new-${i}`, i * 1000, 0),
      node(`old-${i}`, i * 1000 + 10, 10),
    ]).flat();
    const placed = new Set(
      pairs.filter((n) => n.id.startsWith('new-')).map((n) => n.id),
    );
    const report = findNodeOverlaps(pairs, placed);

    expect(report.overlaps).toHaveLength(NODE_OVERLAP_MAX_NODES);
    expect(report.truncated).toBe(true);
  });
});
