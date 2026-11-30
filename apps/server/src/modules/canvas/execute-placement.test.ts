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

import { autoHeightKey } from '@huabu/shared/canvas-engine';

import { executeOnServer, hydrateCanvasNodes } from './canvas-executor.js';
import { subscribeCanvasUpdates } from './canvas-sync.js';
import { placementReport } from './execute-placement.js';
import { executeRfsCommands } from '../remote_fs/space-execute.js';
import { getCanvasStore, resetStorageCache, space } from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

import type { CanvasNodeId } from '@huabu/shared';
import type { CanvasNode } from '@huabu/shared/canvas-engine';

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

/** What a page that shows the Space does once it has laid a Note out. */
async function measure(nodeId: string, intrinsicHeight: number) {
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

describe('placement report and content-driven heights', () => {
  it('names an auto-height Note without waiting when no page is listening', async () => {
    const started = Date.now();
    const { nodeId, response } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );

    expect(response.unmeasured).toEqual([nodeId]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('gives up on a listening page that does not measure in time', async () => {
    const { nodeId } = await createNote(
      'Plan',
      { x: 0, y: 0 },
      { width: 400, height: 'auto' },
    );
    const leave = subscribeCanvasUpdates(CANVAS, () => {});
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

    const leave = subscribeCanvasUpdates(CANVAS, () => {});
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
