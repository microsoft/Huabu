// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { editsPerCommand } from '@huabu/shared';
import {
  COMMAND_META,
  extractCanvasChanges,
  invertDelta,
} from '@huabu/shared/canvas-engine';

const workspaceState = vi.hoisted(() => ({ path: '' }));
vi.mock('../workspace.js', () => ({
  getWorkspacePath: () => workspaceState.path,
  getWorkspaceKey: () => workspaceState.path,
  // Writes hold a Workspace lease; this suite has one fixed Workspace.
  acquireWorkspaceOperationLease: () => ({
    workspaceKey: workspaceState.path,
    release: () => {},
  }),
}));

import { applyDeltasOnServer, executeOnServer } from './canvas-executor.js';
import {
  assertCurrentCanvasCommands,
  assertCurrentCanvasNodeTypes,
  CanvasWritePolicyError,
} from './canvas-write-policy.js';
import canvasRoutes from './canvas.route.js';
import { refreshCanvasDirIndex } from '../storage/canvas-dirs.js';
import { getCanvasStore, space } from '../storage/index.js';

import type { CanvasCommand, ExecuteOriginator } from '@huabu/shared';
import type { Delta } from '@huabu/shared/canvas-engine';

interface TestNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  parentId?: string;
  style?: { width: number; height: number };
  data: Record<string, unknown>;
}

function preview(id = 'node-preview', targetCanvasId = 'canvas-a'): TestNode {
  return {
    id,
    type: 'spacePreview',
    position: { x: 100, y: 200 },
    style: { width: 720, height: 460 },
    data: { targetCanvasId },
  };
}

function writeCanvas(
  directory: string,
  canvasId: string,
  nodes: unknown[] = [],
  edges: unknown[] = [],
): void {
  const root = path.join(workspaceState.path, directory);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, 'space.json'),
    JSON.stringify({
      canvasId,
      title: directory,
      version: 0,
      state: { nodes, edges },
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  refreshCanvasDirIndex();
}

/**
 * Nodes without the order key a read gives them.
 */
function withoutOrderKeys<T>(nodes: T[] | undefined): T[] | undefined {
  return nodes?.map((node) => {
    const { paintKey: _paintKey, ...data } = (
      node as { data: Record<string, unknown> }
    ).data;
    return { ...node, data };
  });
}

/** Include sidecars, logs, and review records, not just projected topology. */
function diskSnapshot(directory = workspaceState.path): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, diskSnapshot(filename));
    else files[filename] = readFileSync(filename).toString('base64');
  }
  return files;
}

async function expectRejectedWithoutWrites(
  canvasId: string,
  deltas: Delta[],
  source: ExecuteOriginator['source'],
): Promise<void> {
  const store = getCanvasStore(canvasId);
  const spies = [
    vi.spyOn(store, 'write'),
    vi.spyOn(store, 'writeNode'),
    vi.spyOn(store, 'deleteNode'),
    vi.spyOn(store, 'appendDeltaLogEntry'),
  ];
  const before = diskSnapshot();
  try {
    await expect(
      applyDeltasOnServer({ canvasId, deltas, originator: { source } }),
    ).rejects.toBeInstanceOf(CanvasWritePolicyError);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(diskSnapshot()).toEqual(before);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

beforeEach(() => {
  workspaceState.path = mkdtempSync(
    path.join(tmpdir(), 'huabu-canvas-write-policy-'),
  );
  writeCanvas('Project A', 'canvas-a');
  writeCanvas('Project B', 'canvas-b');
});

afterEach(() => rmSync(workspaceState.path, { recursive: true, force: true }));

describe('Delta replay policy before persistence', () => {
  it.each([
    ['future-invalid', 'ui', 'INSERT_NODE', 'top-level'],
    ['future-invalid', 'agent', 'REPLACE_NODE', 'data'],
    ['canvasRef', 'system', 'INSERT_NODE', 'top-level'],
    ['nodeRef', 'system', 'REPLACE_NODE', 'data'],
  ] as const)(
    'rejects unsupported %s from %s via %s %s without writes',
    async (type, source, operation, discriminator) => {
      const note = {
        ...preview('node-note'),
        type: 'note',
        data: { label: 'Note' },
      };
      writeCanvas('Project A', 'canvas-a', [note]);
      getCanvasStore('canvas-a').writeNode(note.id, {
        nodeId: note.id,
        type: 'note',
        label: 'Note',
        content: 'Original body',
      });
      const unsupported = {
        ...note,
        id: operation === 'INSERT_NODE' ? 'node-unsupported' : note.id,
        ...(discriminator === 'top-level' ? { type } : { data: { type } }),
      };
      const delta: Delta =
        operation === 'INSERT_NODE'
          ? { type: operation, node: unsupported }
          : { type: operation, prev: note, next: unsupported };
      // A valid content edit earlier in the same batch must not leak to disk.
      await expectRejectedWithoutWrites(
        'canvas-a',
        [
          {
            type: 'REPLACE_NODE',
            prev: note,
            next: {
              ...note,
              data: { label: 'Note', content: 'Must not persist' },
            },
          },
          delta,
        ],
        source,
      );
    },
  );

  it.each(['ui', 'system'] as const)(
    'restores ordinary content and edges and removes a Move breadcrumb for %s',
    async (source) => {
      const breadcrumb = preview('node-breadcrumb', 'canvas-b');
      writeCanvas('Project A', 'canvas-a', [breadcrumb]);
      const note = {
        ...preview('node-restored'),
        type: 'note',
        data: { label: 'Restored', content: 'Restored body' },
      };
      const peer = {
        ...note,
        id: 'node-peer',
        data: { label: 'Peer', content: 'Peer body' },
      };
      const edge = { id: 'edge-restored', source: note.id, target: peer.id };
      const out = await applyDeltasOnServer({
        canvasId: 'canvas-a',
        originator: { source },
        deltas: [
          { type: 'DELETE_NODE', node: breadcrumb },
          { type: 'INSERT_NODE', node: note },
          { type: 'INSERT_NODE', node: peer },
          { type: 'INSERT_EDGE', edge },
        ],
      });
      expect(out.toVersion).toBe(1);
      expect(getCanvasStore('canvas-a').readNode(note.id)?.content).toBe(
        'Restored body',
      );
      expect((await space('canvas-a').read())?.state).toMatchObject({
        nodes: [
          expect.objectContaining({ id: note.id }),
          expect.objectContaining({ id: peer.id }),
        ],
        edges: [edge],
      });
      expect(getCanvasStore('canvas-a').readDeltaLogSince(0)).toHaveLength(1);
    },
  );
});

describe('Rejected public reverts retain review records', () => {
  it('returns 409 without writes for a legacy node type revert', async () => {
    writeCanvas('Project A', 'canvas-a', []);
    const delta: Delta = {
      type: 'INSERT_NODE',
      node: { ...preview('node-legacy'), type: 'canvasRef' },
    };
    const [record] = extractCanvasChanges([invertDelta(delta)]);
    const handle = space('canvas-a');
    const records = await handle.changes.append('thread-review', [record]);
    const app = Fastify();
    await app.register(canvasRoutes, { prefix: '/canvas' });
    const before = diskSnapshot();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/canvas/canvas-a/threads/thread-review/changes/${records[0].id}/revert`,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ message: expect.any(String) });
      expect(await handle.changes.read('thread-review')).toEqual(records);
      expect(diskSnapshot()).toEqual(before);
    } finally {
      await app.close();
    }
  });
});

describe('Legacy portal projection on read', () => {
  it('ignores legacy topology on read without rewriting disk', async () => {
    writeCanvas(
      'Project A',
      'canvas-a',
      [
        { ...preview('node-old'), type: 'canvasRef' },
        {
          id: 'node-pin',
          type: 'frameRef',
          parentId: 'node-old',
          position: { x: 10, y: 20 },
          data: {},
        },
        {
          id: 'node-child',
          type: 'note',
          parentId: 'node-pin',
          position: { x: 3, y: 4 },
          data: {},
        },
        { id: 'node-ref', type: 'nodeRef', position: { x: 0, y: 0 }, data: {} },
      ],
      [{ id: 'edge-old', source: 'node-old', target: 'node-child' }],
    );
    const filename = path.join(workspaceState.path, 'Project A', 'space.json');
    const before = readFileSync(filename, 'utf8');
    const loaded = await space('canvas-a').read();
    expect(withoutOrderKeys(loaded?.state.nodes)).toEqual([
      {
        id: 'node-child',
        type: 'note',
        position: { x: 113, y: 224 },
        data: {},
      },
    ]);
    expect(loaded?.state.edges).toEqual([]);
    expect(readFileSync(filename, 'utf8')).toBe(before);
  });
});

describe('Canonical canvas write boundaries', () => {
  it('accepts the full registry, including UI-only commands, but requires a discriminator', () => {
    expect(() =>
      assertCurrentCanvasCommands(
        Object.keys(COMMAND_META).map((type) => ({ type })),
      ),
    ).not.toThrow();
    for (const command of [null, {}, { type: 42 }]) {
      expect(() => assertCurrentCanvasCommands([command])).toThrow(
        CanvasWritePolicyError,
      );
    }
    expect(() =>
      assertCurrentCanvasNodeTypes([{}, { type: 'note' }, { data: {} }]),
    ).not.toThrow();
    for (const node of [{ type: null }, { data: { type: 42 } }]) {
      expect(() => assertCurrentCanvasNodeTypes([node])).toThrow(
        CanvasWritePolicyError,
      );
    }
  });

  it.each(['future-invalid', 'canvasRef'])(
    'cannot persist %s through commands',
    async (nodeType) => {
      writeCanvas('Project A', 'canvas-a', [
        { ...preview('node-note'), type: 'note', data: {} },
      ]);
      const app = Fastify();
      await app.register(canvasRoutes, { prefix: '/canvas' });
      try {
        const before = await space('canvas-a').read();
        const diskBefore = diskSnapshot();
        for (const command of [
          {
            type: 'CREATE_NODES',
            nodes: [{ nodeType, position: { x: 0, y: 0 } }],
          },
          { type: 'CHANGE_NODE_TYPE', nodeId: 'node-note', to: nodeType },
          {
            type: 'MERGE_NODE_DATA',
            patches: [{ nodeId: 'node-note', patch: { type: nodeType } }],
          },
          { type: 'CHANGE_NODE_TYPE', nodeId: 'node-missing', to: nodeType },
        ]) {
          const response = await app.inject({
            method: 'POST',
            url: '/canvas/canvas-a/execute',
            payload: {
              edits: editsPerCommand([command]),
            },
          });
          if (response.statusCode === 200) {
            expect(response.json().edits[0].results[0].applied).toBe(false);
            expect(response.json().toVersion).toBe(before?.version);
          } else {
            expect(response.statusCode).toBe(409);
          }
          expect(diskSnapshot()).toEqual(diskBefore);
        }
        expect(await space('canvas-a').read()).toEqual(before);
      } finally {
        await app.close();
      }
    },
  );

  it('preserves unknown types on read but rejects writing them back', async () => {
    const node = { ...preview(), type: 'future-invalid' };
    writeCanvas('Project A', 'canvas-a', [node]);
    const before = diskSnapshot();
    expect(
      withoutOrderKeys((await space('canvas-a').read())?.state.nodes),
    ).toEqual([node]);
    expect(diskSnapshot()).toEqual(before);
    const app = Fastify();
    await app.register(canvasRoutes, { prefix: '/canvas' });
    try {
      // Any structure edit would store the unknown node again.
      const moved = await app.inject({
        method: 'POST',
        url: '/canvas/canvas-a/execute',
        payload: {
          edits: editsPerCommand([
            {
              type: 'SET_NODE_GEOMETRY',
              items: [{ nodeId: node.id, position: { x: 9, y: 9 } }],
            },
          ]),
        },
      });
      expect(moved.statusCode).toBe(409);
      expect(diskSnapshot()).toEqual(before);
    } finally {
      await app.close();
    }
  });

  it.each([
    { type: 'FUTURE_COMMAND' },
    { type: 'toString' },
    { type: '__proto__' },
    { type: 'SET_PORTAL_NODE_PINS', updates: [] },
    { type: 'CREATE_NODES', nodes: [{ nodeType: 'future-invalid' }] },
    {
      type: 'CREATE_NODES',
      nodes: [{ nodeType: 'image', data: { type: 'future-invalid' } }],
    },
  ])('preflights $type before any media I/O or disk write', async (invalid) => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response('unused', { headers: { 'content-type': 'image/png' } }),
      );
    const before = diskSnapshot();
    try {
      await expect(
        executeOnServer({
          canvasId: 'canvas-a',
          originator: { source: 'agent' },
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'image',
                  data: { src: 'https://example.com/a.png' },
                },
              ],
            },
            invalid,
          ] as unknown as CanvasCommand[],
        }),
      ).rejects.toBeInstanceOf(CanvasWritePolicyError);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(diskSnapshot()).toEqual(before);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
