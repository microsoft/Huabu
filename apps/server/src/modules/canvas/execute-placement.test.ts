// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The placement report an Agent's write is answered with: which of the
 * nodes it placed cover a sibling, and which have a height no page has
 * measured yet.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  autoHeightKey,
  estimateNodeTextBox,
  estimatedSizeKey,
  getLayoutNodeSize,
  measuredSizeKey,
} from '@huabu/shared/canvas-engine';

import { executeOnServer, hydrateCanvasNodes } from './canvas-executor.js';
import { subscribeCanvasUpdates } from './canvas-sync.js';
import {
  placementMeasureWaitMs,
  placementReport,
} from './execute-placement.js';
import { executeRfsCommands } from '../remote_fs/space-execute.js';
import { getCanvasStore, resetStorageCache, space } from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

import type { CanvasNodeId } from '@huabu/shared';
import type { CanvasNode, Delta } from '@huabu/shared/canvas-engine';

const CANVAS = 'canvas-placement';
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-placement-'));
  setWorkspacePath(tmp);
  getCanvasStore(CANVAS).write({
    canvasId: CANVAS,
    title: null,
    version: 1,
    state: { nodes: [], edges: [] },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
});

afterEach(() => {
  resetStorageCache();
  rmSync(tmp, { recursive: true, force: true });
});

async function createNote(
  label: string,
  position: { x: number; y: number },
  size?: { width: number; height: number | 'auto' },
) {
  const response = await executeRfsCommands(CANVAS, {
    commands: [
      {
        type: 'CREATE_NODES',
        nodes: [
          {
            nodeType: 'note',
            data: { label, content: `# ${label}` },
            position,
            ...(size ? { size } : {}),
          },
        ],
      },
    ],
  });
  const nodeId = response.results[0]?.nodes?.[0]?.nodeId;
  if (!nodeId) throw new Error('note was not created');
  return { response, nodeId };
}

async function storedNode(nodeId: string): Promise<CanvasNode> {
  const canvas = await space(CANVAS).read();
  const node = (canvas?.state.nodes as CanvasNode[]).find(
    (candidate) => candidate.id === nodeId,
  );
  if (!node) throw new Error('node is gone');
  return node;
}

/** The stored node with its content, as measurement keys are computed from. */
async function hydratedNode(nodeId: string): Promise<CanvasNode> {
  const [node] = hydrateCanvasNodes(
    await space(CANVAS).nodes.readMany([nodeId]),
    [await storedNode(nodeId)],
  );
  if (!node) throw new Error('node is gone');
  return node;
}

async function versionOf(): Promise<number> {
  const canvas = await space(CANVAS).read();
  if (!canvas) throw new Error('Space is gone');
  return canvas.version;
}

/** What a page that shows the Space does once it has laid a Note out. */
async function measure(
  nodeId: string,
  intrinsicHeight: number,
  extra: { provisional?: boolean } = {},
) {
  const handle = space(CANVAS);
  const canvas = await handle.read();
  const stored = (canvas?.state.nodes as CanvasNode[]).filter(
    (node) => node.id === nodeId,
  );
  const [node] = hydrateCanvasNodes(
    await handle.nodes.readMany([nodeId]),
    stored,
  );
  if (!node) throw new Error('node is gone');
  await executeOnServer({
    canvasId: CANVAS,
    commands: [
      {
        type: 'APPLY_MEASURED_HEIGHT',
        items: [
          {
            nodeId: nodeId as CanvasNodeId,
            intrinsicHeight,
            measuredFor: autoHeightKey(node),
            ...extra,
          },
        ],
      },
    ],
    originator: { source: 'ui' },
  });
}

describe('placement report on an Agent write', () => {
  it('names the node a new node covers', async () => {
    const first = await createNote('Diagram', { x: 0, y: 0 });
    const second = await createNote('Screenshot', { x: 100, y: 100 });

    expect(first.response.overlaps).toBeUndefined();
    expect(second.response.overlaps).toEqual([
      {
        nodeId: second.nodeId,
        label: 'Screenshot',
        overlaps: [{ nodeId: first.nodeId, label: 'Diagram' }],
      },
    ]);
    expect(second.response.unmeasured).toBeUndefined();
  });

  it('says nothing when the new node is clear', async () => {
    await createNote('Diagram', { x: 0, y: 0 });
    const { response } = await createNote('Screenshot', { x: 450, y: 0 });

    expect(response.overlaps).toBeUndefined();
    expect(response.overlapsTruncated).toBeUndefined();
  });

  it('reports the state the request ends in, not the one it passes through', async () => {
    const first = await createNote('Diagram', { x: 0, y: 0 });
    const second = await createNote('Screenshot', { x: 450, y: 0 });

    const moved = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [{ nodeId: second.nodeId, position: { x: 50, y: 50 } }],
        },
        {
          type: 'SET_NODE_GEOMETRY',
          items: [{ nodeId: second.nodeId, position: { x: 450, y: 0 } }],
        },
      ],
    });
    expect(moved.overlaps).toBeUndefined();

    const dropped = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [{ nodeId: second.nodeId, position: { x: 50, y: 50 } }],
        },
      ],
    });
    expect(dropped.overlaps).toEqual([
      {
        nodeId: second.nodeId,
        label: 'Screenshot',
        overlaps: [{ nodeId: first.nodeId, label: 'Diagram' }],
      },
    ]);
  });

  it('leaves an overlap alone when the request only recolours a node', async () => {
    await createNote('Diagram', { x: 0, y: 0 });
    const second = await createNote('Screenshot', { x: 100, y: 100 });

    const recoloured = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            { nodeId: second.nodeId, patch: { style: { accent: 'blue' } } },
          ],
        },
      ],
    });

    expect(recoloured.results[0]?.applied).toBe(true);
    expect(recoloured.overlaps).toBeUndefined();
  });

  it('answers a repeated request with where its nodes stand now', async () => {
    const first = await createNote('Diagram', { x: 0, y: 0 });
    const request = {
      operationId: '7a1f0a52-6a8c-4d0e-9d0e-5f6f0d0c9b11',
      commands: [
        {
          type: 'CREATE_NODES' as const,
          nodes: [
            {
              nodeType: 'note' as const,
              data: { label: 'Screenshot', content: '# Screenshot' },
              position: { x: 100, y: 100 },
            },
          ],
        },
      ],
    };
    const once = await executeRfsCommands(CANVAS, request, {
      principalId: 'agent',
    });
    const again = await executeRfsCommands(CANVAS, request, {
      principalId: 'agent',
    });

    expect(again.replayed).toBe(true);
    expect(again.overlaps).toEqual(once.overlaps);
    expect(again.overlaps?.[0]?.overlaps).toEqual([
      { nodeId: first.nodeId, label: 'Diagram' },
    ]);
  });
});

describe('how long a report waits for a page', () => {
  it('allows more time the more nodes there are to measure, up to a ceiling', () => {
    expect(placementMeasureWaitMs(1)).toBe(5000);
    expect(placementMeasureWaitMs(24)).toBe(7300);
    expect(placementMeasureWaitMs(60)).toBe(10900);
    expect(placementMeasureWaitMs(500)).toBe(15000);
  });
});

describe('placement report and content-driven heights', () => {
  it('gives a new auto-height Note the default fixed height when no page can measure it', async () => {
    const started = Date.now();
    const { nodeId, response } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );

    expect(response.fixedHeight).toEqual([nodeId]);
    expect(response.unmeasured).toBeUndefined();
    // Nobody to wait for.
    expect(Date.now() - started).toBeLessThan(1000);
    const note = await storedNode(nodeId);
    expect(note.data.heightMode).toBe('fixed');
    expect(note.style).toMatchObject({ width: 400, height: 300 });
    // The response states the height the Note ended up with.
    expect(response.results[0]?.nodes?.[0]).toMatchObject({
      width: 400,
      height: 300,
    });
  });

  it('states the height a page measured while the request waited', async () => {
    // A page: measures every Note it is told was created.
    const leave = subscribeCanvasUpdates(
      CANVAS,
      (event) => {
        if (event.type !== 'update') return;
        for (const delta of event.data.deltas as Delta[]) {
          if (delta.type === 'INSERT_NODE') void measure(delta.node.id, 600);
        }
      },
      { page: true },
    );
    try {
      const { nodeId, response } = await createNote(
        'Plan',
        { x: 0, y: 0 },
        { width: 400, height: 'auto' },
      );

      const stored = getLayoutNodeSize(await storedNode(nodeId));
      expect(stored.h).toBeGreaterThan(500);
      expect(response.results[0]?.nodes?.[0]).toMatchObject({
        width: 400,
        height: stored.h,
      });
      expect(response.fixedHeight).toBeUndefined();
      expect(response.unmeasured).toBeUndefined();
      expect((await storedNode(nodeId)).data.heightMode).toBe('auto');
    } finally {
      leave();
    }
  });

  it('reports overlaps with the fixed height the Note ends up with', async () => {
    const below = await createNote('Below', { x: 0, y: 200 });
    const { nodeId, response } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );

    expect(response.overlaps).toEqual([
      {
        nodeId,
        label: 'Plan',
        overlaps: [{ nodeId: below.nodeId, label: 'Below' }],
      },
    ]);
  });

  it('leaves an existing auto-height Note alone and names it', async () => {
    const { nodeId } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );

    // The same Note, reported on by a later write that did not create it.
    await executeOnServer({
      canvasId: CANVAS,
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [
            {
              nodeId: nodeId as CanvasNodeId,
              size: { width: 400, height: 'auto' },
            },
          ],
        },
      ],
      originator: { source: 'ui' },
    });
    expect(await placementReport(CANVAS, [nodeId])).toEqual({
      unmeasured: [nodeId],
    });
    expect((await storedNode(nodeId)).data.heightMode).toBe('auto');
  });

  it('does not wait for a server-side observer, which measures nothing', async () => {
    const leave = subscribeCanvasUpdates(CANVAS, () => {});
    try {
      const started = Date.now();
      const { nodeId, response } = await createNote(
        'Plan',
        { x: 0, y: 0 },
        { width: 400, height: 'auto' },
      );

      expect(response.fixedHeight).toEqual([nodeId]);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      leave();
    }
  });

  it('leaves a Note the user pinned while the request waited', async () => {
    // A page that does not measure, and a user who resizes the new Note.
    const leave = subscribeCanvasUpdates(
      CANVAS,
      (event) => {
        if (event.type !== 'update') return;
        for (const delta of event.data.deltas as Delta[]) {
          if (delta.type !== 'INSERT_NODE') continue;
          void executeOnServer({
            canvasId: CANVAS,
            commands: [
              {
                type: 'SET_NODE_GEOMETRY',
                items: [
                  {
                    nodeId: delta.node.id as CanvasNodeId,
                    size: { width: 400, height: 520 },
                  },
                ],
              },
            ],
            originator: { source: 'ui' },
          });
        }
      },
      { page: true },
    );
    try {
      const started = Date.now();
      const { nodeId, response } = await createNote(
        'Plan',
        { x: 0, y: 0 },
        { width: 400, height: 'auto' },
      );

      // Pinned, so there is nothing left to wait for.
      expect(Date.now() - started).toBeLessThan(2000);
      expect(response.fixedHeight).toBeUndefined();
      expect(response.unmeasured).toBeUndefined();
      expect((await storedNode(nodeId)).style).toMatchObject({ height: 520 });
      expect(response.results[0]?.nodes?.[0]).toMatchObject({ height: 520 });
    } finally {
      leave();
    }
  });

  it('keeps waiting through a provisional measurement', async () => {
    await executeOnServer({
      canvasId: CANVAS,
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-plan' as CanvasNodeId,
              nodeType: 'note',
              data: { label: 'Plan', content: '# Plan' },
              position: { x: 0, y: 0 },
              size: { width: 400, height: 'auto' },
            },
          ],
        },
      ],
      originator: { source: 'agent' },
    });
    // What a page reports while an image in the Note is still decoding.
    await measure('node-plan', 120, { provisional: true });
    const leave = subscribeCanvasUpdates(CANVAS, () => {}, { page: true });
    try {
      const started = Date.now();
      const report = await placementReport(CANVAS, ['node-plan'], {
        waitMs: 80,
        pollMs: 10,
        createdNodeIds: ['node-plan'],
      });

      expect(Date.now() - started).toBeGreaterThanOrEqual(70);
      expect(report).toEqual({ fixedHeight: ['node-plan'] });
    } finally {
      leave();
    }
  });

  it('gives up on a listening page that does not measure in time', async () => {
    const { nodeId } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );
    await executeOnServer({
      canvasId: CANVAS,
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [
            {
              nodeId: nodeId as CanvasNodeId,
              size: { width: 400, height: 'auto' },
            },
          ],
        },
      ],
      originator: { source: 'ui' },
    });
    const leave = subscribeCanvasUpdates(CANVAS, () => {}, { page: true });
    try {
      const started = Date.now();
      expect(
        await placementReport(CANVAS, [nodeId], { waitMs: 60, pollMs: 10 }),
      ).toEqual({ unmeasured: [nodeId] });
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    } finally {
      leave();
    }
  });

  it('does not wait for a fixed-height Note', async () => {
    const { nodeId } = await createNote('Plan', { x: 0, y: 0 });
    const started = Date.now();

    expect(await placementReport(CANVAS, [nodeId], { waitMs: 5000 })).toEqual(
      {},
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('uses the height a page measures while it waits', async () => {
    const below = await createNote('Below', { x: 0, y: 200 });
    const { nodeId } = await executeOnServer({
      canvasId: CANVAS,
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-plan',
              nodeType: 'note',
              data: { label: 'Plan', content: '# Plan' },
              position: { x: 0, y: 0 },
              size: { width: 400, height: 'auto' },
            },
          ],
        },
      ],
      originator: { source: 'agent' },
    }).then(() => ({ nodeId: 'node-plan' }));

    // Unmeasured, the Note is a placeholder that ends above `below`.
    expect(await placementReport(CANVAS, [nodeId], { wait: false })).toEqual({
      unmeasured: [nodeId],
    });

    const leave = subscribeCanvasUpdates(CANVAS, () => {}, { page: true });
    const report = placementReport(CANVAS, [nodeId], {
      waitMs: 3000,
      pollMs: 10,
    }).finally(leave);
    await measure(nodeId, 600);

    expect(await report).toEqual({
      overlaps: [
        {
          nodeId,
          label: 'Plan',
          overlaps: [{ nodeId: below.nodeId, label: 'Below' }],
        },
      ],
    });
  });
});

describe('placement report and Text nodes no page measured', () => {
  const body = '画布是人和代理共用的记忆，不是过程记录。'.repeat(8);

  async function createText(position: { x: number; y: number }) {
    const response = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'text',
              data: { label: 'Why', content: body },
              position,
            },
          ],
        },
      ],
    });
    const nodeId = response.results[0]?.nodes?.[0]?.nodeId;
    if (!nodeId) throw new Error('text was not created');
    return { response, nodeId };
  }

  it('stores an estimated box and says so', async () => {
    const { nodeId, response } = await createText({ x: 0, y: 0 });

    expect(response.estimated).toEqual([nodeId]);
    expect(response.unmeasured).toBeUndefined();
    const text = await storedNode(nodeId);
    const hydrated = await hydratedNode(nodeId);
    const box = estimateNodeTextBox(hydrated);
    expect(box?.height).toBeGreaterThan(300);
    expect(getLayoutNodeSize(text)).toEqual({ w: box?.width, h: box?.height });
    // One size in the response: the estimate, not the placeholder the write
    // recorded.
    expect(response.results[0]?.nodes?.[0]).toMatchObject({
      width: box?.width,
      height: box?.height,
    });
    // A footprint, not a measurement: a page that renders it still reports.
    expect(text.data.measuredSize).toMatchObject({
      measuredFor: estimatedSizeKey(hydrated),
    });
    expect(text.data.measuredSize).not.toMatchObject({
      measuredFor: measuredSizeKey(hydrated),
    });
  });

  it('finds what the estimated box covers', async () => {
    // Clear of the placeholder a Text is stored with, inside its real box.
    const below = await createNote('Below', { x: 0, y: 250 });
    const { nodeId, response } = await createText({ x: 0, y: 0 });

    expect(response.overlaps).toEqual([
      {
        nodeId,
        label: 'Why',
        overlaps: [{ nodeId: below.nodeId, label: 'Below' }],
      },
    ]);
  });

  it('gives way to the box a page measures', async () => {
    const { nodeId } = await createText({ x: 0, y: 0 });
    const hydrated = await hydratedNode(nodeId);

    await executeOnServer({
      canvasId: CANVAS,
      commands: [
        {
          type: 'APPLY_MEASURED_SIZE',
          items: [
            {
              nodeId: nodeId as CanvasNodeId,
              width: 400,
              height: 777,
              measuredFor: measuredSizeKey(hydrated),
            },
          ],
        },
      ],
      originator: { source: 'ui' },
    });

    expect(getLayoutNodeSize(await storedNode(nodeId))).toEqual({
      w: 400,
      h: 777,
    });
    // Measured now, so a later report has nothing to say about its height.
    expect(await placementReport(CANVAS, [nodeId])).toEqual({});
    expect(getLayoutNodeSize(await storedNode(nodeId)).h).toBe(777);
  });

  it('reports a Frame that grew around the estimated Text onto a neighbour', async () => {
    const frame = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'frame',
              data: { label: 'Group' },
              position: { x: 0, y: 0 },
            },
          ],
        },
      ],
    });
    const frameId = frame.results[0]?.nodes?.[0]?.nodeId ?? '';
    // Clear of the empty Frame, inside what it becomes around the Text.
    const below = await createNote('Below', { x: 0, y: 420 });

    const text = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'text',
              data: { label: 'Why', content: body },
              position: { x: 20, y: 80 },
              parentId: frameId,
            },
          ],
        },
      ],
    });

    expect(text.estimated).toHaveLength(1);
    expect(text.overlaps).toEqual([
      {
        nodeId: frameId,
        label: 'Group',
        overlaps: [{ nodeId: below.nodeId, label: 'Below' }],
      },
    ]);
  });

  it('estimates again when the font changes', async () => {
    const created = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'text',
              data: { label: 'Hi', content: '你好' },
              position: { x: 0, y: 0 },
            },
          ],
        },
      ],
    });
    const nodeId = created.results[0]?.nodes?.[0]?.nodeId ?? '';
    expect(created.results[0]?.nodes?.[0]).toMatchObject({ height: 47 });

    const enlarged = await executeRfsCommands(CANVAS, {
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId, patch: { style: { fontSize: 48 } } }],
        },
      ],
    });

    expect(enlarged.estimated).toEqual([nodeId]);
    expect(getLayoutNodeSize(await storedNode(nodeId)).h).toBe(92);
  });

  it('does not wait for a page to measure a Text it already estimated', async () => {
    const { nodeId } = await createText({ x: 0, y: 0 });
    // A page that renders the Text at the estimated size reports nothing.
    const leave = subscribeCanvasUpdates(CANVAS, () => {}, { page: true });
    try {
      const started = Date.now();
      const moved = await executeRfsCommands(CANVAS, {
        commands: [
          {
            type: 'SET_NODE_GEOMETRY',
            items: [{ nodeId, position: { x: 900, y: 0 } }],
          },
        ],
      });

      expect(Date.now() - started).toBeLessThan(1000);
      expect(moved.estimated).toEqual([nodeId]);
    } finally {
      leave();
    }
  });

  it('reports an earlier estimate on a repeat without writing again', async () => {
    const { nodeId } = await createText({ x: 0, y: 0 });
    const version = await versionOf();

    expect(
      await placementReport(CANVAS, [nodeId], { wait: false, settle: false }),
    ).toEqual({ estimated: [nodeId] });
    expect(await versionOf()).toBe(version);
  });
});
