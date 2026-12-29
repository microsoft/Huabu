// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, it, expect } from 'vitest';

import { executeCanvasCommands } from '../index.js';

import type { CanvasNode, CanvasEdge } from '../interfaces.js';

const HINT = { intrinsicHeight: 260, measuredFor: '1:abc' };

function run(node: CanvasNode, to: 'text' | 'note' | 'frame') {
  return executeCanvasCommands(
    {
      source: 'ui',
      commands: [{ type: 'CHANGE_NODE_TYPE', nodeId: node.id as never, to }],
    },
    { nodes: [node], edges: [] as CanvasEdge[], canvasId: 'c1' },
  ).writeResult.nodes[0];
}

function dataOf(node: CanvasNode): Record<string, unknown> {
  return node.data as Record<string, unknown>;
}

describe('CHANGE_NODE_TYPE height ownership', () => {
  it('keeps the Markdown, identity and footprint through promotion and ungrouping', () => {
    const note = {
      id: 'n1',
      type: 'note',
      position: { x: 10, y: 15 },
      style: { width: 300, height: 220 },
      data: {
        type: 'note',
        label: 'Topic',
        content: '**intro**',
        heightMode: 'auto',
        autoHeight: HINT,
      },
    };
    const frame = run(note, 'frame');
    expect(frame).toMatchObject({
      ...note,
      type: 'frame',
      data: { content: '**intro**', sizing: 'hug' },
    });
    expect(frame.data).not.toHaveProperty('autoHeight');
    expect(frame.data).not.toHaveProperty('heightMode');
    const child = { ...note, id: 'child', parentId: 'n1' };
    const edges = [{ id: 'e1', source: 'n1', target: 'child' }];
    const result = executeCanvasCommands(
      {
        source: 'ui',
        commands: [{ type: 'DISSOLVE_FRAME', frameId: frame.id as never }],
      },
      { nodes: [frame, child], edges, canvasId: 'c1' },
    ).writeResult;
    expect(result.nodes.find((n) => n.id === 'n1')).toMatchObject({
      type: 'note',
      data: { content: '**intro**' },
    });
    expect(
      result.nodes.find((n) => n.id === 'child')?.parentId,
    ).toBeUndefined();
    expect(result.edges).toEqual(edges);
  });
  it('persists the retained Note and fits its Hug parent on agent ungroup', () => {
    const outer = {
      id: 'outer',
      type: 'frame',
      position: { x: 0, y: 0 },
      style: { width: 400, height: 300 },
      data: { sizing: 'hug' },
    };
    const inner = {
      ...outer,
      id: 'inner',
      parentId: outer.id,
      data: { content: 'Intro' },
    };
    const child = {
      id: 'child',
      type: 'note',
      parentId: inner.id,
      position: { x: 20, y: 20 },
      data: {},
    };
    const { writeResult, pendingEffects } = executeCanvasCommands(
      {
        source: 'agent',
        commands: [{ type: 'DISSOLVE_FRAME', frameId: inner.id as never }],
      },
      { nodes: [outer, inner, child], edges: [], canvasId: 'c1' },
    );
    expect(pendingEffects.mutatedNodes).toContainEqual(
      expect.objectContaining({
        id: inner.id,
        type: 'note',
        data: expect.objectContaining({ content: 'Intro' }),
      }),
    );
    const parent = writeResult.nodes.find((n) => n.id === outer.id);
    const retained = writeResult.nodes.find((n) => n.id === inner.id);
    expect(retained?.parentId).toBe(outer.id);
    expect(Number(parent?.style?.width)).toBeGreaterThanOrEqual(
      Number(retained?.position.x) + Number(retained?.style?.width),
    );
  });

  it('drops the measurement hint when a note becomes text', () => {
    // The hint's reference width and rendering pipeline are constants of
    // the node *type* — deliberately outside the key, because a constant
    // needs no proof. Converting changes the type, so the proof is void
    // in a way nothing downstream could detect.
    const converted = run(
      {
        id: 'n1',
        type: 'note',
        position: { x: 0, y: 0 },
        style: { width: 400, height: 264 },
        measured: { width: 400, height: 264 },
        data: {
          type: 'note',
          content: '**hi**',
          heightMode: 'auto',
          autoHeight: HINT,
        },
      } as CanvasNode,
      'text',
    );

    expect(converted.type).toBe('text');
    expect(dataOf(converted).autoHeight).toBeUndefined();
    // Ownership is meaningless on an always-content type, and a stale
    // flag would be misread if the node is converted back.
    expect(dataOf(converted).heightMode).toBeUndefined();
  });

  it('drops the hint and pins the footprint when text becomes a note', () => {
    const converted = run(
      {
        id: 'n1',
        type: 'text',
        position: { x: 0, y: 0 },
        style: { width: 200 },
        measured: { width: 200, height: 120 },
        data: { type: 'text', content: 'hi', autoHeight: HINT },
      } as CanvasNode,
      'note',
    );

    expect(converted.type).toBe('note');
    expect(dataOf(converted).autoHeight).toBeUndefined();
    // The height is carried over to keep the footprint from moving, so
    // ownership must say `fixed` to match. Left as `auto` with no hint,
    // the node would materialize to the policy minimum and collapse on a
    // conversion whose whole point is that nothing appears to move.
    expect((converted.style as { height?: number }).height).toBe(120);
    expect(dataOf(converted).heightMode).toBe('fixed');
  });
});
