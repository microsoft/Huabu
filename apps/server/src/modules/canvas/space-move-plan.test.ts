// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  describeFrameLayout,
  executeCanvasCommands,
  materializeAutoHeight,
  resolveHeightMode,
  seedNodeOrder,
} from '@huabu/shared/canvas-engine';

import { buildSpaceMovePlan, SpaceMovePlanError } from './space-move-plan.js';

import type { CanvasEdge, CanvasNode } from '@huabu/shared/canvas-engine';

function node(
  id: string,
  type: string,
  x: number,
  y: number,
  parentId?: string,
): CanvasNode {
  return {
    id,
    type,
    position: { x, y },
    data: { type, label: id },
    style: { width: 100, height: 80 },
    ...(parentId ? { parentId } : {}),
  };
}

describe('buildSpaceMovePlan', () => {
  it('keeps a Frame’s reading order without deriving it from paint order', () => {
    const frame = node('frame', 'frame', 0, 0);
    frame.data = {
      layoutMode: 'column',
      gridCount: 1,
      layoutOrder: [['b', 'a']],
    };
    const a = node('a', 'note', 0, 0, 'frame');
    const b = node('b', 'note', 0, 200, 'frame');
    a.data.frameColumn = 0;
    b.data.frameColumn = 0;
    const plan = buildSpaceMovePlan({
      // As the source Space is read: the stored list becomes the children's
      // own track keys, which travel with them.
      sourceNodes: seedNodeOrder([frame, a, b]),
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: ['frame'],
      destinationCanvasId: 'destination',
      createSourcePreview: false,
    });
    const output = executeCanvasCommands(
      { source: 'system', commands: plan.commands },
      { nodes: [], edges: [], canvasId: 'destination' },
    ).writeResult.nodes;
    const moved = output.find((n) => n.type === 'frame');
    expect(moved?.data).not.toHaveProperty('layoutOrder');
    expect(describeFrameLayout(output, moved?.id ?? '')).toEqual({
      mode: 'column',
      tracks: [[plan.nodeIdMap.get('b'), plan.nodeIdMap.get('a')]],
    });
  });
  it('keeps the order of children that shared a track key, under their new ids', () => {
    const frame = node('frame', 'frame', 0, 0);
    frame.data = { layoutMode: 'column', gridCount: 1 };
    // Put into the same gap by two pages at once: one key, read in id order.
    const a = node('a', 'note', 0, 0, 'frame');
    const b = node('b', 'note', 0, 200, 'frame');
    a.data = { ...a.data, frameColumn: 0, trackKey: 'a1' };
    b.data = { ...b.data, frameColumn: 0, trackKey: 'a1' };
    const plan = buildSpaceMovePlan({
      sourceNodes: seedNodeOrder([frame, b, a]),
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: ['frame'],
      destinationCanvasId: 'destination',
      createSourcePreview: false,
    });
    const output = executeCanvasCommands(
      { source: 'system', commands: plan.commands },
      { nodes: [], edges: [], canvasId: 'destination' },
    ).writeResult.nodes;
    const keyOf = (sourceId: string) =>
      output.find((n) => n.id === plan.nodeIdMap.get(sourceId))?.data
        .trackKey as string;
    // The keys alone say it now; the new ids are random.
    expect(keyOf('a') < keyOf('b')).toBe(true);
  });
  it.each([
    { selectedNodeIds: ['pdf'] },
    { selectedNodeIds: ['pdf', 'notes'] },
  ])(
    'moves PDF-owned notes without using them for placement ($selectedNodeIds)',
    ({ selectedNodeIds }) => {
      const pdf = node('pdf', 'pdf', 600, 400);
      pdf.data = {
        ...pdf.data,
        noteNodeId: 'notes',
        properties: { citation: 'note' },
      };
      const plan = buildSpaceMovePlan({
        sourceNodes: [
          pdf,
          {
            ...node('notes', 'note', 0, 0),
            data: { content: 'Notes about note' },
          },
        ],
        sourceEdges: [],
        destinationNodes: [],
        selectedNodeIds,
        destinationCanvasId: 'destination',
        createSourcePreview: true,
      });
      const moved = executeCanvasCommands(
        { source: 'system', commands: plan.commands },
        { nodes: [], edges: [], canvasId: 'destination' },
      ).writeResult.nodes;
      const movedPdf = moved.find((entry) => entry.type === 'pdf')!;
      expect(moved).toHaveLength(2);
      const notes = moved.find((entry) => entry.type === 'note');
      expect(movedPdf.data.noteNodeId).toBe(notes?.id);
      expect(notes?.data.content).toBe('Notes about note');
      expect(notes?.hidden).toBe(true);
      expect(movedPdf.data.properties).toEqual({ citation: 'note' });
      expect(movedPdf.position).toEqual({ x: 0, y: 0 });
      expect(plan.sourceCommands[1]).toMatchObject({
        type: 'CREATE_NODES',
        nodes: [{ nodeType: 'spacePreview', position: { x: 600, y: 400 } }],
      });
    },
  );

  it('ignores owned Notes when finding space to the right of destination nodes', () => {
    const destinationPdf = node('existing-pdf', 'pdf', 200, 0);
    destinationPdf.data.noteNodeId = 'existing-notes';
    const plan = buildSpaceMovePlan({
      sourceNodes: [node('pdf', 'pdf', 600, 400)],
      sourceEdges: [],
      destinationNodes: [
        destinationPdf,
        node('existing-notes', 'note', 10000, 0),
      ],
      selectedNodeIds: ['pdf'],
      destinationCanvasId: 'destination',
      createSourcePreview: false,
    });
    expect(plan.commands[0]).toMatchObject({
      type: 'CREATE_NODES',
      nodes: [{ nodeType: 'pdf', position: { x: 460, y: 0 } }],
    });
  });
  it.each([
    { name: 'legacy auto', data: {}, height: undefined },
    {
      name: 'legacy auto with a stale measurement',
      data: { autoHeight: { intrinsicHeight: 420, measuredFor: 'old' } },
      height: undefined,
    },
    { name: 'legacy fixed', data: {}, height: 172 },
    {
      name: 'explicit auto with a numeric footprint',
      data: { heightMode: 'auto' },
      height: 388,
    },
    { name: 'explicit fixed', data: { heightMode: 'fixed' }, height: 224 },
  ])(
    'preserves $name Note height ownership and geometry after execution',
    ({ data, height }) => {
      const source = node('note', 'note', 50, 60);
      source.style = {
        width: 320,
        ...(height === undefined ? {} : { height }),
      };
      source.data = { ...source.data, ...data, content: 'Preserve my height.' };
      const before = structuredClone(source);
      const expectedMode = resolveHeightMode(source);
      const expectedSize = materializeAutoHeight(source).style;
      const plan = buildSpaceMovePlan({
        sourceNodes: [source],
        sourceEdges: [],
        destinationNodes: [],
        selectedNodeIds: [source.id],
        destinationCanvasId: 'destination',
        createSourcePreview: false,
      });
      expect(plan.commands[0]).toMatchObject({
        type: 'CREATE_NODES',
        nodes: [{ data: { heightMode: expectedMode } }],
      });
      const moved = executeCanvasCommands(
        { source: 'system', commands: plan.commands },
        { nodes: [], edges: [], canvasId: 'destination' },
      ).writeResult.nodes[0];
      expect(resolveHeightMode(moved)).toBe(expectedMode);
      expect(moved.style).toEqual(expectedSize);
      expect(moved.data.autoHeight).toEqual(source.data.autoHeight);
      expect(source).toEqual(before);
    },
  );

  it('does not carry same-Space Sigil bindings into another Space', () => {
    const ink = node('ink', 'sketch', 0, 0);
    ink.data.strokes = [
      {
        id: 'stroke-original',
        points: [
          [0, 0],
          [20, 20],
        ],
        color: 'black',
        size: 2,
        createdAt: 1,
        resourceBinding: {
          id: 'binding',
          targetNodeId: 'source-pdf',
          targetType: 'pdf',
          label: 'Paper',
          fingerprint: '1234567890abcdef',
          strokeIds: ['stroke-original', 's2', 's3', 's4'],
        },
      },
    ];
    const plan = buildSpaceMovePlan({
      sourceNodes: [ink],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: [ink.id],
      destinationCanvasId: 'destination',
      createSourcePreview: false,
    });
    expect(plan.commands[0]).toMatchObject({
      type: 'CREATE_NODES',
      nodes: [
        {
          data: {
            strokes: [
              {
                id: expect.not.stringMatching(/^stroke-original$/),
                points: [
                  [0, 0],
                  [20, 20],
                ],
                resourceBinding: undefined,
              },
            ],
          },
        },
      ],
    });
    expect(ink.data.strokes).toMatchObject([
      { resourceBinding: { id: 'binding' } },
    ]);
  });
  it('deduplicates selected Frame descendants and preserves local geometry', () => {
    const frame = node('frame-a', 'frame', 50, 60);
    const child = node('node-a', 'note', 10, 20, frame.id);
    const plan = buildSpaceMovePlan({
      sourceNodes: [frame, child],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: [frame.id, child.id],
      destinationCanvasId: 'destination',
      createSourcePreview: true,
    });

    expect(plan.rootIds).toEqual([frame.id]);
    expect(plan.movedIds).toEqual(new Set([frame.id, child.id]));
    const create = plan.commands[0];
    expect(create.type).toBe('CREATE_NODES');
    if (create.type !== 'CREATE_NODES') return;
    const movedFrame = create.nodes.find((item) => item.nodeType === 'frame');
    const movedChild = create.nodes.find((item) => item.nodeType === 'note');
    expect(movedFrame?.position).toEqual({ x: 0, y: 0 });
    expect(movedChild?.position).toEqual({ x: 10, y: 20 });
    expect(movedChild?.parentId).toBe(movedFrame?.id);
    expect(plan.sourceCommands[1]).toMatchObject({
      type: 'CREATE_NODES',
      nodes: [
        {
          id: plan.sourcePreviewNodeId,
          nodeType: 'spacePreview',
          data: { targetCanvasId: 'destination' },
          position: { x: 50, y: 60 },
          size: { width: 400, height: 120 },
        },
      ],
    });
  });

  it('preserves internal edges and reports boundary edges', () => {
    const first = node('node-a', 'note', 0, 0);
    const second = node('node-b', 'note', 120, 0);
    const outside = node('node-c', 'note', 240, 0);
    const edges: CanvasEdge[] = [
      {
        id: 'edge-internal',
        source: first.id,
        target: second.id,
        data: { edgeStyle: { label: 'kept', strokeWidth: 4 } },
      },
      {
        id: 'edge-boundary',
        source: second.id,
        target: outside.id,
      },
    ];
    const plan = buildSpaceMovePlan({
      sourceNodes: [first, second, outside],
      sourceEdges: edges,
      destinationNodes: [],
      selectedNodeIds: [first.id, second.id],
      destinationCanvasId: 'destination',
      createSourcePreview: true,
    });

    expect(plan.commands[1]).toMatchObject({
      type: 'CONNECT_NODES',
      edges: [{ style: { label: 'kept', strokeWidth: 4 } }],
    });
    expect(plan.omittedBoundaryEdges).toEqual([
      {
        edgeId: 'edge-boundary',
        source: second.id,
        target: outside.id,
      },
    ]);
  });

  it('keeps Agent thread identity while assigning a fresh node id', () => {
    const agent = node('node-agent', 'question', 0, 0);
    agent.data = {
      type: 'question',
      label: 'Agent',
      threadId: 'thread-agent',
      status: 'done',
    };
    const plan = buildSpaceMovePlan({
      sourceNodes: [agent],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: [agent.id],
      destinationCanvasId: 'destination',
      createSourcePreview: true,
    });

    expect(plan.movedThreadIds).toEqual(['thread-agent']);
    expect(plan.nodeIdMap.get(agent.id)).not.toBe(agent.id);
    const create = plan.commands[0];
    expect(create.type).toBe('CREATE_NODES');
    if (create.type !== 'CREATE_NODES') return;
    expect(create.nodes[0]?.data).toMatchObject({
      threadId: 'thread-agent',
      status: 'done',
    });
  });

  it('rejects managed reference nodes', () => {
    expect(() =>
      buildSpaceMovePlan({
        sourceNodes: [node('node-ref', 'nodeRef', 0, 0)],
        sourceEdges: [],
        destinationNodes: [],
        selectedNodeIds: ['node-ref'],
        destinationCanvasId: 'destination',
        createSourcePreview: true,
      }),
    ).toThrow(SpaceMovePlanError);
  });

  it('keeps a shortcut compact regardless of the moved footprint', () => {
    const large = node('large', 'frame', -100, -200);
    large.style = { width: 5000, height: 4000 };

    const plan = buildSpaceMovePlan({
      sourceNodes: [large],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: [large.id],
      destinationCanvasId: 'destination',
      createSourcePreview: true,
    });

    expect(plan.sourceCommands[1]).toMatchObject({
      type: 'CREATE_NODES',
      nodes: [
        {
          position: { x: -100, y: -200 },
          size: { width: 400, height: 120 },
        },
      ],
    });
  });

  it('omits the source Preview when it is not requested', () => {
    const moved = node('node-a', 'note', 10, 20);
    const plan = buildSpaceMovePlan({
      sourceNodes: [moved],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: [moved.id],
      destinationCanvasId: 'destination',
      createSourcePreview: false,
    });

    expect(plan.sourcePreviewNodeId).toBeNull();
    expect(plan.sourceCommands).toEqual([
      { type: 'DELETE_NODES', nodeIds: [moved.id] },
    ]);
  });

  it('rejects orphaned PDF companion Notes unless includeLinkedPdfOwners is set', () => {
    const pdf = node('pdf', 'pdf', 320, 180);
    pdf.data = { ...pdf.data, label: 'Paper', noteNodeId: 'notes' };
    const notes = {
      ...node('notes', 'note', 0, 0),
      data: { label: 'Notes', content: 'Companion body' },
    };

    expect(() =>
      buildSpaceMovePlan({
        sourceNodes: [pdf, notes],
        sourceEdges: [],
        destinationNodes: [],
        selectedNodeIds: ['notes'],
        destinationCanvasId: 'destination',
        createSourcePreview: true,
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'pdf-owner-missing',
        nodeId: 'notes',
        linkedPdfOwners: [{ noteNodeId: 'notes', pdfNodeId: 'pdf' }],
      }),
    );

    const expanded = buildSpaceMovePlan({
      sourceNodes: [pdf, notes],
      sourceEdges: [],
      destinationNodes: [],
      selectedNodeIds: ['notes'],
      destinationCanvasId: 'destination',
      createSourcePreview: true,
      includeLinkedPdfOwners: true,
    });
    expect(expanded.rootIds).toEqual(['pdf']);
    expect(expanded.movedIds).toEqual(new Set(['pdf', 'notes']));
    expect(expanded.linkedPdfOwners).toEqual([
      { noteNodeId: 'notes', pdfNodeId: 'pdf' },
    ]);
  });
});
