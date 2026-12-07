// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Compare-and-swap (optimistic concurrency) tests for the headless
 * executor's `MERGE_NODE_DATA` content path.
 *
 * Covers the Phase 2 write guard: agent-originated content rewrites must
 * carry an `expectRev` matching the node's current authored-content
 * revision; ui / system writes are unconditional; non-content patches
 * (label only) are never guarded.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { builtInAgentCanvasCommandsParamsSchema } from '@huabu/shared';
import {
  nodeRevisionOf,
  extractCanvasChanges,
  isChangeStale,
} from '@huabu/shared/canvas-engine';

import { applyDeltasOnServer, executeOnServer } from './canvas-executor.js';
import { setSourceTurnProvider } from './source-turn.js';
import { setAgentChangeReviewConfig } from '../agent/change-review-config.js';
import { handleCanvasCommands } from '../agent/tools/handlers/canvas-write.js';
import {
  space,
  getCanvasStore,
  getStructuredStore,
  updateNode,
  withCanvasMutex,
} from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

import type {
  CanvasCommand,
  CanvasNodeId,
  ExecuteOriginator,
} from '@huabu/shared';

let tmp: string;
const originalDataDir = process.env.HUABU_DATA_DIR;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-cas-'));
  process.env.HUABU_DATA_DIR = tmp;
  setWorkspacePath(tmp);
});

afterEach(() => {
  if (originalDataDir === undefined) {
    delete process.env.HUABU_DATA_DIR;
  } else {
    process.env.HUABU_DATA_DIR = originalDataDir;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** Seed a Space with one note (topology entry + `.md` body). */
function seedNote(
  canvasId: string,
  id: string,
  content: string,
  type = 'note',
): void {
  const store = getCanvasStore(canvasId);
  store.write({
    canvasId,
    title: null,
    version: 1,
    state: {
      nodes: [{ id, type, position: { x: 0, y: 0 }, data: { label: 'A' } }],
      edges: [],
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.writeNode(id, { nodeId: id, type, label: 'A', content });
}

/** Current authored-content rev, computed exactly as the executor does. */
function currentRev(canvasId: string, id: string): string {
  const nc = getCanvasStore(canvasId).readNode(id);
  return nodeRevisionOf({
    content: nc?.content,
    src: typeof nc?.src === 'string' ? nc.src : undefined,
  });
}

function bodyOf(canvasId: string, id: string): string | undefined {
  return getCanvasStore(canvasId).readNode(id)?.content ?? undefined;
}

describe('agent property mutations', () => {
  const AGENT: ExecuteOriginator = {
    source: 'agent',
    threadId: 'property-thread',
  };
  const merge = (
    canvasId: string,
    nodeId: string,
    patch: Record<string, unknown>,
    expectRev?: string,
  ) =>
    executeOnServer({
      canvasId,
      originator: AGENT,
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: nodeId as never,
              patch,
              ...(expectRev !== undefined ? { expectRev } : {}),
            },
          ],
        },
      ],
    });

  it('applies a properties-only patch without a read or a revision and preserves unrelated authored fields', async () => {
    seedNote('properties', 'pdf', 'Extracted body', 'pdf');
    const nodes = space('properties').nodes;
    await updateNode(nodes, 'pdf', {
      apply: (record) => ({
        ...record!,
        properties: { year: 2026, reviewed: false },
      }),
    });
    const revision = currentRev('properties', 'pdf');
    // No `expectRev`: the agent never read the node.
    const unread = await merge('properties', 'pdf', {
      properties: { year: null, authors: ['Ada'] },
    });
    expect(unread.conflicts ?? []).toHaveLength(0);
    expect(unread.results[0]?.applied).toBe(true);
    const record = (await nodes.read('pdf'))!.record;
    expect(record).toMatchObject({
      properties: { reviewed: false, authors: ['Ada'] },
      content: 'Extracted body',
    });
    expect(record.properties).not.toHaveProperty('year');
    // Properties are not part of the revision: it is the one from before.
    expect(currentRev('properties', 'pdf')).toBe(revision);
    expect(unread.nodeContentRevisions).toEqual({ pdf: revision });
  });

  it('adds a tag although the body was edited since the agent read the node', async () => {
    seedNote('tags', 'n1', 'body as the agent read it');
    const readRev = currentRev('tags', 'n1');
    // A person saves the body after the agent's read.
    await updateNode(space('tags').nodes, 'n1', {
      apply: (record) => ({ ...record!, content: 'body typed since' }),
    });
    expect(currentRev('tags', 'n1')).not.toBe(readRev);

    // With the revision of its read (existing prompts and Kits send one)…
    const stale = await merge(
      'tags',
      'n1',
      { properties: { tags: ['physics'] }, propertyDisplayKeys: ['tags'] },
      readRev,
    );
    expect(stale.conflicts ?? []).toHaveLength(0);
    expect(stale.results[0]?.applied).toBe(true);
    // …and with a revision that never existed: it is ignored, not checked.
    const nonsense = await merge(
      'tags',
      'n1',
      { properties: { status: 'read' } },
      'not-a-revision',
    );
    expect(nonsense.conflicts ?? []).toHaveLength(0);
    expect(getCanvasStore('tags').readNode('n1')).toMatchObject({
      content: 'body typed since',
      properties: { tags: ['physics'], status: 'read' },
      propertyDisplayKeys: ['tags'],
    });
  });

  it('still refuses a patch that rewrites the body together with properties', async () => {
    seedNote('both', 'n1', 'original body');
    const unread = await merge('both', 'n1', {
      content: 'rewritten',
      properties: { status: 'read' },
    });
    expect(unread.conflicts).toEqual([
      expect.objectContaining({ nodeId: 'n1', reason: 'not-read' }),
    ]);
    const stale = await merge(
      'both',
      'n1',
      { content: 'rewritten', properties: { status: 'read' } },
      'stale-revision',
    );
    expect(stale.conflicts).toEqual([
      expect.objectContaining({ nodeId: 'n1', reason: 'stale' }),
    ]);
    // The refused command changed nothing, its properties included.
    const refused = getCanvasStore('both').readNode('n1');
    expect(refused?.content).toBe('original body');
    expect(refused?.properties).toBeUndefined();

    const fresh = await merge(
      'both',
      'n1',
      { content: 'rewritten', properties: { status: 'read' } },
      currentRev('both', 'n1'),
    );
    expect(fresh.conflicts ?? []).toHaveLength(0);
    expect(getCanvasStore('both').readNode('n1')).toMatchObject({
      content: 'rewritten',
      properties: { status: 'read' },
    });
  });

  it('keeps both when two writers change different keys, and the last writer of one key', async () => {
    seedNote('writers', 'n1', 'body');
    // Neither writer has seen the other's write.
    await merge('writers', 'n1', { properties: { tags: ['a'] } });
    await merge('writers', 'n1', { properties: { status: 'read' } });
    expect(getCanvasStore('writers').readNode('n1')?.properties).toEqual({
      tags: ['a'],
      status: 'read',
    });
    await merge('writers', 'n1', { properties: { status: 'first' } });
    await merge('writers', 'n1', { properties: { status: 'second' } });
    expect(getCanvasStore('writers').readNode('n1')?.properties).toEqual({
      tags: ['a'],
      status: 'second',
    });
    expect(bodyOf('writers', 'n1')).toBe('body');
  });
});

describe('atomic automatic label commits', () => {
  it('protects a queued user rename from automatic preprocessing under the Canvas mutex', async () => {
    seedNote('canvas-title', 'node-q', 'Body must survive', 'question');
    let release!: () => void;
    let entered!: () => void;
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = withCanvasMutex('canvas-title', async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await locked;
    const manual = executeOnServer({
      canvasId: 'canvas-title',
      originator: { source: 'ui' },
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: 'node-q' as never,
              patch: { label: 'User name', labelSource: 'user' },
            },
          ],
        },
      ],
    });
    const automatic = executeOnServer({
      canvasId: 'canvas-title',
      originator: { source: 'system' },
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: 'node-q' as never,
              patch: { label: 'Late preprocess', labelSource: 'auto' },
            },
          ],
        },
      ],
    });
    release();
    await hold;
    await manual;
    await automatic;
    expect(getCanvasStore('canvas-title').readNode('node-q')).toMatchObject({
      label: 'User name',
      labelSource: 'user',
      content: 'Body must survive',
    });
  });

  it.each(['user', 'agent'])(
    'drops only late auto-label fields over a protected %s label',
    async (source) => {
      seedNote('canvas-title', 'node-q', 'Body must survive', 'question');
      await executeOnServer({
        canvasId: 'canvas-title',
        originator: { source: 'system' },
        commands: [
          {
            type: 'MERGE_NODE_DATA',
            patches: [
              {
                nodeId: 'node-q' as never,
                patch: { label: 'Protected', labelSource: source },
              },
            ],
          },
        ],
      });
      await executeOnServer({
        canvasId: 'canvas-title',
        originator: { source: 'system' },
        commands: [
          {
            type: 'MERGE_NODE_DATA',
            patches: [
              {
                nodeId: 'node-q' as never,
                patch: {
                  label: 'Late preprocess',
                  labelSource: 'auto',
                  summary: 'New summary',
                },
              },
            ],
          },
        ],
      });
      expect(getCanvasStore('canvas-title').readNode('node-q')).toMatchObject({
        label: 'Protected',
        labelSource: source,
        content: 'Body must survive',
        summary: 'New summary',
      });
    },
  );
});

function imageStyleOf(
  canvasId: string,
  nodeId: string,
): { width?: unknown; height?: unknown } {
  const canvas = getCanvasStore(canvasId).read();
  const nodes = (canvas?.state.nodes ?? []) as Array<{
    id?: unknown;
    style?: unknown;
  }>;
  const node = nodes.find((n) => n.id === nodeId);
  return ((node as { style?: unknown } | undefined)?.style ?? {}) as Record<
    string,
    unknown
  >;
}

function mergeContent(
  nodeId: string,
  content: string,
  expectRev?: string,
): CanvasCommand {
  return {
    type: 'MERGE_NODE_DATA',
    patches: [
      { nodeId, patch: { content }, ...(expectRev ? { expectRev } : {}) },
    ],
  } as unknown as CanvasCommand;
}

const AGENT: ExecuteOriginator = { source: 'agent' };
const UI: ExecuteOriginator = { source: 'ui' };

describe('executeOnServer — Agent change review policy', () => {
  it('persists review records when automatic acceptance is disabled', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });

    expect(out.changes).toHaveLength(1);
    expect(await space('c1').changes.read('thread-1')).toHaveLength(1);
  });

  it('auto-accepts new changes without deleting existing review records', async () => {
    seedNote('c1', 'n1', 'hello');
    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'first', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });
    const existing = await space('c1').changes.read('thread-1');
    expect(existing).toHaveLength(1);

    setAgentChangeReviewConfig({ autoAcceptSpaceChanges: true });
    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'second', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });

    expect(out.changes).toBeUndefined();
    expect(bodyOf('c1', 'n1')).toBe('second');
    expect(await space('c1').changes.read('thread-1')).toEqual(existing);
  });
});

describe('executeOnServer — Agent sources', () => {
  const sourcesOf = (canvasId: string, id: string) =>
    (
      (getCanvasStore(canvasId).read()?.state.nodes ?? []) as {
        id: string;
        data?: Record<string, unknown>;
      }[]
    ).find((node) => node.id === id)?.data?.['agentSources'];

  it('names the conversation on the node an Agent changed, outside its review record', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });

    expect(sourcesOf('c1', 'n1')).toEqual([
      { threadId: 'thread-1', kind: 'update', at: expect.any(Number) },
    ]);
    // The record reverts the body alone, so keeping or reverting the change
    // leaves the source where it is.
    expect(out.changes?.[0]?.fingerprintKeys).toContain('content');
    expect(JSON.stringify(out.changes)).not.toContain('agentSources');
  });

  it('records a source when changes are accepted automatically', async () => {
    seedNote('c1', 'n1', 'hello');
    setAgentChangeReviewConfig({ autoAcceptSpaceChanges: true });

    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });

    expect(await space('c1').changes.read('thread-1')).toHaveLength(0);
    expect(sourcesOf('c1', 'n1')).toMatchObject([{ threadId: 'thread-1' }]);
  });

  it('keeps one entry per conversation, the latest first, and leaves an earlier change revertable', async () => {
    seedNote('c1', 'n1', 'hello');
    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'first', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      computeChanges: true,
      publish: false,
    });
    await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'n1', patch: { properties: { year: 2026 } } }],
        } as unknown as CanvasCommand,
      ],
      originator: { source: 'agent', threadId: 'thread-2' },
      computeChanges: true,
      publish: false,
    });

    expect(sourcesOf('c1', 'n1')).toMatchObject([
      { threadId: 'thread-2', kind: 'update' },
      { threadId: 'thread-1', kind: 'update' },
    ]);
    // Another conversation's source on the node does not make the first
    // conversation's change look modified since.
    const [record] = await space('c1').changes.read('thread-1');
    const canvas = getCanvasStore('c1').read();
    const stored = getCanvasStore('c1').readNode('n1');
    const nodes = (
      (canvas?.state.nodes ?? []) as {
        id: string;
        data?: Record<string, unknown>;
      }[]
    ).map((node) =>
      node.id === 'n1'
        ? {
            ...node,
            data: {
              ...node.data,
              content: stored?.content,
              provenance: stored?.provenance,
            },
          }
        : node,
    );
    expect(record && isChangeStale(record, nodes as never, [])).toBe(false);
  });

  it('names the turn the write was made in, when the process can tell', async () => {
    seedNote('c1', 'n1', 'hello');
    setSourceTurnProvider(async (canvasId, threadId) =>
      canvasId === 'c1' && threadId === 'thread-1' ? 'turn-7' : undefined,
    );
    try {
      await executeOnServer({
        canvasId: 'c1',
        commands: [mergeContent('n1', 'first', currentRev('c1', 'n1'))],
        originator: { source: 'agent', threadId: 'thread-1' },
        publish: false,
      });
      expect(sourcesOf('c1', 'n1')).toEqual([
        {
          threadId: 'thread-1',
          kind: 'update',
          at: expect.any(Number),
          turn: 'turn-7',
        },
      ]);

      // A history that cannot be read does not refuse the write.
      setSourceTurnProvider(async () => {
        throw new Error('history unavailable');
      });
      await executeOnServer({
        canvasId: 'c1',
        commands: [mergeContent('n1', 'second', currentRev('c1', 'n1'))],
        originator: { source: 'agent', threadId: 'thread-1' },
        publish: false,
      });
      expect(bodyOf('c1', 'n1')).toBe('second');
      expect(sourcesOf('c1', 'n1')).toEqual([
        { threadId: 'thread-1', kind: 'update', at: expect.any(Number) },
      ]);
    } finally {
      setSourceTurnProvider(undefined);
    }
  });

  it('records nothing for a move, a person, or a write without a conversation', async () => {
    seedNote('c1', 'n1', 'hello');
    await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [{ nodeId: 'n1', position: { x: 40, y: 40 } }],
        } as unknown as CanvasCommand,
      ],
      originator: { source: 'agent', threadId: 'thread-1' },
      publish: false,
    });
    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'mine')],
      originator: UI,
      publish: false,
    });
    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'agent', currentRev('c1', 'n1'))],
      originator: AGENT,
      publish: false,
    });

    expect(bodyOf('c1', 'n1')).toBe('agent');
    expect(sourcesOf('c1', 'n1')).toBeUndefined();
  });

  it('does not let an Agent write, forge or erase a source itself', async () => {
    seedNote('c1', 'n1', 'hello');
    await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'first', currentRev('c1', 'n1'))],
      originator: { source: 'agent', threadId: 'thread-1' },
      publish: false,
    });
    const stored = sourcesOf('c1', 'n1');
    const patch = (agentSources: unknown): CanvasCommand =>
      ({
        type: 'MERGE_NODE_DATA',
        patches: [{ nodeId: 'n1', patch: { agentSources } }],
      }) as unknown as CanvasCommand;

    // The plain execute entry takes any patch key and names no conversation.
    await executeOnServer({
      canvasId: 'c1',
      commands: [patch([{ threadId: 'forged', kind: 'create', at: 1 }])],
      originator: AGENT,
      publish: false,
    });
    expect(sourcesOf('c1', 'n1')).toEqual(stored);
    await executeOnServer({
      canvasId: 'c1',
      commands: [patch(null)],
      originator: AGENT,
      publish: false,
    });
    expect(sourcesOf('c1', 'n1')).toEqual(stored);
  });

  it('marks a node the Agent made as created by its conversation', async () => {
    seedNote('c1', 'n1', 'hello');
    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'note',
              data: { label: 'New', content: 'made' },
              position: { x: 500, y: 0 },
            },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: { source: 'agent', threadId: 'thread-1' },
      publish: false,
    });
    const created = out.deltas.flatMap((delta) =>
      delta.type === 'INSERT_NODE' ? [delta.node.id] : [],
    )[0];

    expect(created && sourcesOf('c1', created)).toMatchObject([
      { threadId: 'thread-1', kind: 'create' },
    ]);
    expect(sourcesOf('c1', 'n1')).toBeUndefined();
  });
});

describe('executeOnServer — MERGE_NODE_DATA CAS', () => {
  it('applies an agent write whose expectRev matches the current rev', async () => {
    seedNote('c1', 'n1', 'hello');
    const rev = currentRev('c1', 'n1');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world', rev)],
      originator: AGENT,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    expect(out.toVersion).toBe(out.fromVersion + 1);
    expect(bodyOf('c1', 'n1')).toBe('world');
  });

  it('rejects an agent write with a stale expectRev — nothing mutates', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world', 'staleRev')],
      originator: AGENT,
    });

    expect(out.conflicts).toHaveLength(1);
    expect(out.conflicts?.[0]).toMatchObject({
      nodeId: 'n1',
      reason: 'stale',
      expectedRev: 'staleRev',
      currentContent: 'hello',
    });
    expect(out.toVersion).toBe(out.fromVersion); // no version bump
    expect(bodyOf('c1', 'n1')).toBe('hello'); // body untouched
    expect(out.results.every((r) => !r.applied)).toBe(true);
  });

  it('rejects an agent content write with NO expectRev (never read)', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world')],
      originator: AGENT,
    });

    expect(out.conflicts).toHaveLength(1);
    expect(out.conflicts?.[0]?.reason).toBe('not-read');
    expect(out.conflicts?.[0]?.expectedRev).toBeUndefined();
    expect(bodyOf('c1', 'n1')).toBe('hello');
  });

  it('allows a ui write with no expectRev (trusted, unconditional)', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'world')],
      originator: UI,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    expect(bodyOf('c1', 'n1')).toBe('world');
  });

  it('does not guard a label-only agent patch (outside the rev key set)', async () => {
    seedNote('c1', 'n1', 'hello');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'n1', patch: { label: 'Renamed' } }],
        } as unknown as CanvasCommand,
      ],
      originator: AGENT,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    expect(bodyOf('c1', 'n1')).toBe('hello');
  });

  it('does not guard a src-only agent write (media pointer, never read)', async () => {
    // A media node's `src` is a short pointer reached via the artifact it
    // points at, never via a `nodes/<label>.md` read — so the read-set never
    // holds its rev. Guarding it would reject every legit `src` rewrite as
    // `not-read`; `src` writes are therefore unconditional, like ui writes.
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'm1',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Pic', src: 'artifacts/old.png' },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.writeNode('m1', {
      nodeId: 'm1',
      type: 'image',
      label: 'Pic',
      src: 'artifacts/old.png',
      content: '',
    });

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'm1', patch: { src: 'artifacts/new.png' } }],
        } as unknown as CanvasCommand,
      ],
      originator: AGENT,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    expect(out.toVersion).toBe(out.fromVersion + 1);
    expect(getCanvasStore('c1').readNode('m1')?.src).toBe('new.png');
  });

  it('auto-updates image height when MERGE_NODE_DATA rewrites src', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'm1',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Pic', src: 'old.svg' },
            style: { width: 300, height: 300 },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.writeNode('m1', {
      nodeId: 'm1',
      type: 'image',
      label: 'Pic',
      src: 'old.svg',
      content: '',
    });
    await space('c1').artifacts.put(
      'new.svg',
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"></svg>',
      ),
    );

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'm1', patch: { src: 'new.svg' } }],
        } as unknown as CanvasCommand,
      ],
      originator: AGENT,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    expect(getCanvasStore('c1').readNode('m1')?.src).toBe('new.svg');
    const style = imageStyleOf('c1', 'm1');
    expect(style.width).toBe(300);
    expect(style.height).toBe(150);
    expect(out.results[0]?.nodes).toEqual([
      { nodeId: 'm1', width: 300, height: 150, src: 'new.svg' },
    ]);
  });

  it('recomputes image height when SET_NODE_GEOMETRY pins a mismatched size', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'g1',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Pic', src: 'pic.svg' },
            style: { width: 400, height: 300 },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.writeNode('g1', {
      nodeId: 'g1',
      type: 'image',
      label: 'Pic',
      src: 'pic.svg',
      content: '',
    });
    await space('c1').artifacts.put(
      'pic.svg',
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"></svg>',
      ),
    );

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'SET_NODE_GEOMETRY',
          items: [{ nodeId: 'g1', size: { width: 500, height: 500 } }],
        } as unknown as CanvasCommand,
      ],
      originator: AGENT,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    const style = imageStyleOf('c1', 'g1');
    expect(style.width).toBe(500);
    expect(style.height).toBe(250);
  });
});

describe('executeOnServer — CREATE_NODES id echo', () => {
  it('persists and duplicates inert file references with frontmatter-only labels', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: { nodes: [], edges: [] },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const reference = {
      agentletId: 'offline-device',
      path: '/private/file.tex',
      deviceName: 'Remote',
    };
    const create = await executeOnServer({
      canvasId: 'c1',
      originator: { source: 'ui' },
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-ref',
              nodeType: 'fileReference',
              position: { x: 0, y: 0 },
              data: { label: 'file.tex', fileReference: reference },
            },
          ],
        },
      ],
    });
    expect(create.results[0]?.applied).toBe(true);
    expect(store.read()?.state.nodes).toMatchObject([
      { data: { fileReference: reference } },
    ]);
    expect(store.readNode('node-ref')).toMatchObject({
      label: 'file.tex',
      content: '',
    });
    await executeOnServer({
      canvasId: 'c1',
      originator: { source: 'ui' },
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-ref-copy',
              nodeType: 'fileReference',
              position: { x: 40, y: 40 },
              data: { label: 'file.tex', fileReference: reference },
            },
          ],
        },
      ],
    });
    const nodes = store.read()?.state.nodes ?? [];
    expect(nodes).toHaveLength(2);
    expect(nodes).toMatchObject([
      { data: { fileReference: reference } },
      { data: { fileReference: reference } },
    ]);
    const rejected = await executeOnServer({
      canvasId: 'c1',
      originator: { source: 'ui' },
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            { nodeId: 'node-ref', patch: { content: 'must not be imported' } },
          ],
        },
      ],
    });
    expect(rejected.results[0]?.applied).toBe(false);
    expect(store.readNode('node-ref')?.content).toBe('');
  });
  it('echoes the server-assigned id and label of every created node', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: { nodes: [], edges: [] },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'note',
              position: { x: 0, y: 0 },
              data: { label: 'Finding A', content: 'a' },
            },
            {
              nodeType: 'note',
              position: { x: 200, y: 0 },
              data: { label: 'Finding B', content: 'b' },
            },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: AGENT,
    });

    expect(out.results[0]?.applied).toBe(true);
    const echoed = out.results[0]?.nodes ?? [];
    expect(echoed).toHaveLength(2);
    // Ids are server-assigned (agent omitted them) and unique.
    expect(echoed[0]?.nodeId).toMatch(/^node-/);
    expect(echoed[1]?.nodeId).toMatch(/^node-/);
    expect(echoed[0]?.nodeId).not.toBe(echoed[1]?.nodeId);
    // Labels are echoed so the agent can correlate ids to intent.
    expect(echoed.map((n) => n.label)).toEqual(['Finding A', 'Finding B']);
  });
});

describe('executeOnServer — batch node writes use one ordered backend call', () => {
  it('persists every node in a multi-node batch without self-deadlocking on the canvas lock', async () => {
    // The executor holds `withCanvasMutex` for the whole batch and hands all
    // node mutations to one backend writer call. Two mutated nodes pin that
    // the adapter validates and persists the aggregate once, rather than
    // re-entering the application mutex per node.
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'n1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'A' },
          },
          {
            id: 'n2',
            type: 'note',
            position: { x: 200, y: 0 },
            data: { label: 'B' },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.writeNode('n1', {
      nodeId: 'n1',
      type: 'note',
      label: 'A',
      content: 'a1',
    });
    store.writeNode('n2', {
      nodeId: 'n2',
      type: 'note',
      label: 'B',
      content: 'b1',
    });
    const batchGuard = vi.spyOn(store, 'withValidatedNodeMutationTransaction');

    const out = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            { nodeId: 'n1', patch: { content: 'a2' } },
            { nodeId: 'n2', patch: { content: 'b2' } },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: UI,
    });

    expect(out.conflicts ?? []).toHaveLength(0);
    // The aggregate is strictly checked once for the executor's synchronous
    // sidecar section, rather than reparsed once per write (O(nodes²)).
    expect(batchGuard).toHaveBeenCalledTimes(1);
    // Both `.md` sidecars landed — the batch completed, so no deadlock.
    expect(bodyOf('c1', 'n1')).toBe('a2');
    expect(bodyOf('c1', 'n2')).toBe('b2');
  });
});

describe('executor tombstone resurrection', () => {
  it.each(['initialize', 'delete'] as const)(
    'preserves later PDF data when reverting Note %s',
    async (operation) => {
      seedNote('c1', 'node-pdf', 'Original extraction', 'pdf');
      const initialized = await executeOnServer({
        canvasId: 'c1',
        commands: [{ type: 'INITIALIZE_PDF_NOTE', nodeId: 'node-pdf' }],
        originator: UI,
      });
      const noteId = initialized.results[0].nodes?.[0].nodeId;
      if (!noteId) throw new Error('Missing initialized Note');
      const changed =
        operation === 'initialize'
          ? initialized
          : await executeOnServer({
              canvasId: 'c1',
              commands: [
                { type: 'DELETE_NODES', nodeIds: [noteId as CanvasNodeId] },
              ],
              originator: UI,
            });
      const [change] = extractCanvasChanges(changed.deltas);
      await updateNode(space('c1').nodes, 'node-pdf', {
        apply: (record) => {
          if (!record) throw new Error('Missing PDF');
          return {
            ...record,
            content: 'New extraction',
            label: 'Renamed paper',
            properties: { Status: 'Read' },
            propertyDisplayKeys: ['Status'],
          };
        },
      });
      await applyDeltasOnServer({
        canvasId: 'c1',
        originator: UI,
        deltas: change.revertDeltas,
        change,
      });
      const store = getCanvasStore('c1');
      expect(store.readNode('node-pdf')).toMatchObject({
        content: 'New extraction',
        label: 'Renamed paper',
        properties: { Status: 'Read' },
        propertyDisplayKeys: ['Status'],
      });
      expect(store.read()?.state.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'node-pdf',
            data:
              operation === 'delete'
                ? expect.objectContaining({ noteNodeId: noteId })
                : expect.not.objectContaining({ noteNodeId: noteId }),
          }),
        ]),
      );
      expect(store.readNode(noteId) !== null).toBe(operation === 'delete');
    },
  );

  it('initializes through the built-in public schema and rolls back a failed pair commit', async () => {
    seedNote('c1', 'node-pdf', 'PDF source text', 'pdf');
    const store = getCanvasStore('c1');
    const before = store.read();
    const beforeIds = [...(await space('c1').nodes.list()).keys()].sort();
    const args = builtInAgentCanvasCommandsParamsSchema.parse({
      commands: [{ type: 'INITIALIZE_PDF_NOTE', nodeId: 'node-pdf' }],
    });
    const originalAppend = store.appendDeltaLogEntry;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      throw new Error('injected initialization failure');
    };
    try {
      await expect(
        handleCanvasCommands({ canvasId: 'c1', ...args }),
      ).rejects.toThrow('injected initialization failure');
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }
    expect(store.read()).toEqual(before);
    expect([...(await space('c1').nodes.list()).keys()].sort()).toEqual(
      beforeIds,
    );
    const initialized = JSON.parse(
      await handleCanvasCommands({ canvasId: 'c1', ...args }),
    );
    expect(initialized.results[0].applied).toBe(true);
    const noteId = initialized.results[0].nodes[0].nodeId;
    expect(store.readNode(noteId)?.content).toBe('');
    const repeated = JSON.parse(
      await handleCanvasCommands({ canvasId: 'c1', ...args }),
    );
    expect(repeated.results[0]).toMatchObject({
      applied: false,
      reason: 'no-op',
      nodes: [{ nodeId: noteId }],
    });
    expect(repeated.toVersion).toBe(repeated.fromVersion);
    expect(store.readNode('node-pdf')?.content).toBe('PDF source text');
  });

  it('restores an owned pair atomically and rejects partial or stale reverts', async () => {
    seedNote('c1', 'seed', '');
    await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-pdf',
              nodeType: 'pdf',
              position: { x: 0, y: 0 },
              data: { noteNodeId: 'node-notes' },
            },
            {
              id: 'node-notes',
              nodeType: 'note',
              position: { x: 0, y: 0 },
              data: { content: 'Saved body' },
            },
          ],
        },
      ],
      originator: UI,
    });
    const deleted = await executeOnServer({
      canvasId: 'c1',
      commands: [{ type: 'DELETE_NODES', nodeIds: ['node-pdf'] }],
      originator: UI,
    });
    const [change] = extractCanvasChanges(deleted.deltas);
    const store = getCanvasStore('c1');
    const deletedVersion = store.read()?.version;
    await expect(
      applyDeltasOnServer({
        canvasId: 'c1',
        originator: UI,
        deltas: [change.revertDeltas[0]],
      }),
    ).rejects.toThrow('Invalid PDF note ownership');
    expect(store.read()?.version).toBe(deletedVersion);
    await applyDeltasOnServer({
      canvasId: 'c1',
      originator: UI,
      deltas: change.revertDeltas,
      change,
    });
    expect(store.read()?.state.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'node-pdf',
          data: expect.objectContaining({ noteNodeId: 'node-notes' }),
        }),
        expect.objectContaining({ id: 'node-notes', hidden: true }),
      ]),
    );
    expect(store.readNode('node-notes')?.content).toBe('Saved body');
    const restoredVersion = store.read()?.version;
    await expect(
      applyDeltasOnServer({
        canvasId: 'c1',
        originator: UI,
        deltas: change.revertDeltas,
        change,
      }),
    ).rejects.toThrow('can no longer be reverted');
    expect(store.read()?.version).toBe(restoredVersion);
  });

  function restoredNode(content = 'restored') {
    return {
      id: 'n1',
      type: 'note',
      position: { x: 0, y: 0 },
      data: { label: 'A', content },
    };
  }

  async function deleteSeededNode() {
    seedNote('c1', 'n1', 'before');
    await executeOnServer({
      canvasId: 'c1',
      commands: [
        { type: 'DELETE_NODES', nodeIds: ['n1'] } as unknown as CanvasCommand,
      ],
      originator: UI,
    });
    const store = getCanvasStore('c1');
    expect(store.readNode('n1')).toBeNull();
    expect(store.isNodeWriteSuppressed('n1')).toBe(true);
    return store;
  }

  it('restores a just-deleted sidecar on an INSERT delta revert', async () => {
    const store = await deleteSeededNode();

    const out = await applyDeltasOnServer({
      canvasId: 'c1',
      deltas: [{ type: 'INSERT_NODE', node: restoredNode() }],
      originator: UI,
    });

    expect(out.deltas.map((delta) => delta.type)).toEqual(['INSERT_NODE']);
    expect(store.readNode('n1')?.content).toBe('restored');
    expect(store.isNodeWriteSuppressed('n1')).toBe(false);
  });

  it('lets an intentional CREATE_NODES reuse a just-deleted id', async () => {
    const store = await deleteSeededNode();

    await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'n1',
              nodeType: 'note',
              position: { x: 0, y: 0 },
              data: { label: 'A', content: 'created again' },
            },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: UI,
    });

    expect(store.readNode('n1')?.content).toBe('created again');
    expect(store.isNodeWriteSuppressed('n1')).toBe(false);
  });

  it('keeps the recreated sidecar for DELETE then CREATE in one batch', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');

    await executeOnServer({
      canvasId: 'c1',
      commands: [
        { type: 'DELETE_NODES', nodeIds: ['n1'] } as unknown as CanvasCommand,
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'n1',
              nodeType: 'note',
              position: { x: 0, y: 0 },
              data: { label: 'A', content: 'same-batch recreate' },
            },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: UI,
    });

    expect(store.readNode('n1')?.content).toBe('same-batch recreate');
    expect(store.isNodeWriteSuppressed('n1')).toBe(false);
  });

  it('rejects a non-ok sidecar outcome and rolls topology back', async () => {
    const store = await deleteSeededNode();
    const originalWriteNode = store.writeNode;
    store.writeNode = () => ({ ok: false, reason: 'not-found' });
    try {
      await expect(
        applyDeltasOnServer({
          canvasId: 'c1',
          deltas: [{ type: 'INSERT_NODE', node: restoredNode() }],
          originator: UI,
        }),
      ).rejects.toThrow(/Space write failed.*Space does not exist/);
    } finally {
      store.writeNode = originalWriteNode;
    }

    expect(store.read()?.state.nodes).toEqual([]);
    expect(store.readNode('n1')).toBeNull();
    expect(store.isNodeWriteSuppressed('n1')).toBe(true);
  });

  it('retains the prior tombstone when delta append fails after resurrection', async () => {
    const store = await deleteSeededNode();
    const originalAppend = store.appendDeltaLogEntry;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      throw new Error('injected resurrection append failure');
    };
    try {
      await expect(
        applyDeltasOnServer({
          canvasId: 'c1',
          deltas: [{ type: 'INSERT_NODE', node: restoredNode() }],
          originator: UI,
        }),
      ).rejects.toThrow('injected resurrection append failure');
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }

    expect(store.read()?.state.nodes).toEqual([]);
    expect(store.readNode('n1')).toBeNull();
    expect(store.isNodeWriteSuppressed('n1')).toBe(true);
    expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
      2,
    ]);

    await applyDeltasOnServer({
      canvasId: 'c1',
      deltas: [{ type: 'INSERT_NODE', node: restoredNode('retry') }],
      originator: UI,
    });
    expect(store.readNode('n1')?.content).toBe('retry');
    expect(store.isNodeWriteSuppressed('n1')).toBe(false);
  });

  it('does not clear a tombstone when an unrelated write retains the node', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');
    expect(store.deleteNode('n1')).toBe('deleted');

    const retained = store.read();
    if (!retained) throw new Error('seeded Space missing');
    store.write({
      ...retained,
      version: retained.version + 1,
      updatedAt: retained.updatedAt + 1,
    });
    store.write({
      ...retained,
      version: retained.version + 2,
      state: { ...retained.state, nodes: [] },
      updatedAt: retained.updatedAt + 2,
    });

    const late = await updateNode(
      getStructuredStore().space('c1').nodes,
      'n1',
      {
        apply: () => ({
          nodeId: 'n1',
          type: 'note',
          label: 'A',
          content: 'late',
        }),
      },
    );
    expect(late).toEqual({ status: 'skipped-deleted' });
    expect(store.readNode('n1')).toBeNull();
  });

  it('removes a newly-created delete tombstone when the transaction rolls back', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');
    const originalAppend = store.appendDeltaLogEntry;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      throw new Error('injected delete append failure');
    };
    try {
      await expect(
        executeOnServer({
          canvasId: 'c1',
          commands: [
            {
              type: 'DELETE_NODES',
              nodeIds: ['n1'],
            } as unknown as CanvasCommand,
          ],
          originator: UI,
        }),
      ).rejects.toThrow('injected delete append failure');
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }

    const restored = store.read();
    if (!restored) throw new Error('rolled-back Space missing');
    expect(store.readNode('n1')?.content).toBe('before');
    store.write({
      ...restored,
      version: restored.version + 1,
      state: { ...restored.state, nodes: [] },
      updatedAt: restored.updatedAt + 1,
    });
    expect(store.isNodeWriteSuppressed('n1')).toBe(false);
  });
});

describe('executeOnServer — persistence failure atomicity', () => {
  it('rolls record, affected sidecars, and an appended delta back before a retry', async () => {
    const store = getCanvasStore('c1');
    const before = {
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'n1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'A' },
          },
          {
            id: 'n2',
            type: 'note',
            position: { x: 200, y: 0 },
            data: { label: 'B' },
          },
        ],
        edges: [],
      },
      createdAt: 1,
      updatedAt: 1,
    };
    store.write(before);
    store.writeNode('n1', {
      nodeId: 'n1',
      type: 'note',
      label: 'A',
      content: 'a1',
    });
    store.writeNode('n2', {
      nodeId: 'n2',
      type: 'note',
      label: 'B',
      content: 'b1',
    });
    store.appendDeltaLogEntry({
      version: 1,
      ts: 1,
      commands: [],
      deltas: [],
      originator: UI,
    });
    const logPath = join(tmp, 'c1', '.history', 'delta-log.jsonl');
    appendFileSync(logPath, '{"crash-tail":', 'utf8');

    const commands = [
      {
        type: 'MERGE_NODE_DATA',
        patches: [
          { nodeId: 'n1', patch: { label: 'Renamed A', content: 'a2' } },
        ],
      },
      { type: 'DELETE_NODES', nodeIds: ['n2'] },
      {
        type: 'CREATE_NODES',
        nodes: [
          {
            id: 'n3',
            nodeType: 'note',
            position: { x: 400, y: 0 },
            data: { label: 'C', content: 'c1' },
          },
        ],
      },
    ] as unknown as CanvasCommand[];

    // Simulate the worst useful append failure: the complete row reached disk
    // and then the adapter reported failure. Rollback must truncate that row,
    // not merely repair topology and sidecars.
    const originalAppend = store.appendDeltaLogEntry;
    let failOnce = true;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      if (failOnce) {
        failOnce = false;
        // Model an unrelated external editor landing a sidecar during the
        // failed commit. Rollback owns only ids in this transaction.
        writeFileSync(
          join(tmp, 'c1', 'nodes', 'External.md'),
          '---\nid: external-concurrent\ntype: note\nlabel: External\n---\noutside\n',
          'utf8',
        );
        throw new Error('injected delta append failure');
      }
    };

    try {
      await expect(
        executeOnServer({ canvasId: 'c1', commands, originator: UI }),
      ).rejects.toThrow('injected delta append failure');

      expect(store.read()).toEqual(before);
      expect(store.readNode('n1')).toMatchObject({
        nodeId: 'n1',
        label: 'A',
        content: 'a1',
      });
      expect(store.readNode('n2')).toMatchObject({
        nodeId: 'n2',
        label: 'B',
        content: 'b1',
      });
      expect(store.readNode('n3')).toBeNull();
      expect(readdirSync(join(tmp, 'c1', 'nodes')).sort()).toEqual([
        'A.md',
        'B.md',
        'External.md',
      ]);
      expect(store.readNode('external-concurrent')).toMatchObject({
        label: 'External',
        content: 'outside\n',
      });
      expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
        1,
      ]);
      const repairedLog = readFileSync(logPath, 'utf8');
      expect(repairedLog).not.toContain('crash-tail');
      expect(repairedLog.endsWith('\n')).toBe(true);

      const retried = await executeOnServer({
        canvasId: 'c1',
        commands,
        originator: UI,
      });

      expect(retried.fromVersion).toBe(1);
      expect(retried.toVersion).toBe(2);
      expect(store.read()?.version).toBe(2);
      expect(store.readNode('n1')).toMatchObject({
        label: 'Renamed A',
        content: 'a2',
      });
      expect(store.readNode('n2')).toBeNull();
      expect(store.readNode('n3')).toMatchObject({ label: 'C', content: 'c1' });
      expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
        1, 2,
      ]);
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }
  });

  it('rejects a directory at delta-log.jsonl before mutation and retries at v2', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');
    const before = store.read();
    if (!before) throw new Error('seeded canvas is missing');
    const logPath = join(tmp, 'c1', '.history', 'delta-log.jsonl');
    mkdirSync(logPath, { recursive: true });

    const command = mergeContent('n1', 'after');
    await expect(
      executeOnServer({ canvasId: 'c1', commands: [command], originator: UI }),
    ).rejects.toThrow('Delta log path is not a file');

    // Snapshot validation happens before the commit callback: no sidecar,
    // topology, or version mutation needs rollback.
    expect(store.read()).toEqual(before);
    expect(bodyOf('c1', 'n1')).toBe('before');
    expect(readdirSync(join(tmp, 'c1', 'nodes'))).toEqual(['A.md']);

    rmSync(logPath, { recursive: true });
    const retried = await executeOnServer({
      canvasId: 'c1',
      commands: [command],
      originator: UI,
    });

    expect(retried.fromVersion).toBe(1);
    expect(retried.toVersion).toBe(2);
    expect(bodyOf('c1', 'n1')).toBe('after');
    expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
      2,
    ]);
  });

  it('removes a transaction-created empty history directory after append failure', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');
    const historyPath = join(tmp, 'c1', '.history');
    const originalAppend = store.appendDeltaLogEntry;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      throw new Error('first append failed after write');
    };

    try {
      await expect(
        executeOnServer({
          canvasId: 'c1',
          commands: [mergeContent('n1', 'after')],
          originator: UI,
        }),
      ).rejects.toThrow('first append failed after write');
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }

    expect(store.read()?.version).toBe(1);
    expect(bodyOf('c1', 'n1')).toBe('before');
    expect(existsSync(historyPath)).toBe(false);

    const retried = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'after')],
      originator: UI,
    });
    expect(retried.toVersion).toBe(2);
    expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
      2,
    ]);
  });

  it('preserves unrelated history content created during a failed first append', async () => {
    seedNote('c1', 'n1', 'before');
    const store = getCanvasStore('c1');
    const historyPath = join(tmp, 'c1', '.history');
    const unrelatedPath = join(historyPath, 'external.keep');
    const logPath = join(historyPath, 'delta-log.jsonl');
    const originalAppend = store.appendDeltaLogEntry;
    store.appendDeltaLogEntry = (entry) => {
      originalAppend.call(store, entry);
      writeFileSync(unrelatedPath, 'unrelated', 'utf8');
      throw new Error('first append failed with unrelated history content');
    };

    try {
      await expect(
        executeOnServer({
          canvasId: 'c1',
          commands: [mergeContent('n1', 'after')],
          originator: UI,
        }),
      ).rejects.toThrow('first append failed with unrelated history content');
    } finally {
      store.appendDeltaLogEntry = originalAppend;
    }

    expect(store.read()?.version).toBe(1);
    expect(bodyOf('c1', 'n1')).toBe('before');
    expect(existsSync(logPath)).toBe(false);
    expect(readFileSync(unrelatedPath, 'utf8')).toBe('unrelated');
    expect(readdirSync(historyPath)).toEqual(['external.keep']);

    const retried = await executeOnServer({
      canvasId: 'c1',
      commands: [mergeContent('n1', 'after')],
      originator: UI,
    });
    expect(retried.toVersion).toBe(2);
    expect(readFileSync(unrelatedPath, 'utf8')).toBe('unrelated');
    expect(store.readDeltaLogSince(0).map((entry) => entry.version)).toEqual([
      2,
    ]);
  });

  it('canonicalizes Data Node JSON, persists dataSchema in sidecars only, and guards agent content/schema CAS', async () => {
    seedNote('c1', 'seed', '');
    const store = getCanvasStore('c1');
    const created = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-data-1',
              nodeType: 'data',
              position: { x: 100, y: 100 },
              data: {
                label: 'Repo Config',
                content: '{"repo":"microsoft/Huabu","confirmed":true}',
                dataSchema: {
                  type: 'object',
                  properties: {
                    repo: { type: 'string' },
                    confirmed: { type: 'boolean' },
                  },
                  required: ['repo', 'confirmed'],
                },
              },
            },
          ],
        } as unknown as CanvasCommand,
      ],
      originator: { source: 'agent' },
    });

    expect(created.results[0]?.applied).toBe(true);
    const persistedTopologyNode = store
      .read()
      ?.state.nodes.find((n) => (n as { id?: string }).id === 'node-data-1') as
      | { data?: Record<string, unknown> }
      | undefined;
    expect(persistedTopologyNode?.data?.['content']).toBeUndefined();
    expect(persistedTopologyNode?.data?.['dataSchema']).toBeUndefined();

    const sidecar = store.readNode('node-data-1');
    expect(sidecar?.type).toBe('data');
    expect(sidecar?.content).toBe(
      '{\n  "repo": "microsoft/Huabu",\n  "confirmed": true\n}',
    );
    expect(sidecar?.dataSchema).toEqual({
      type: 'object',
      properties: {
        repo: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
      required: ['repo', 'confirmed'],
      additionalProperties: false,
    });
    const rev1 = created.nodeContentRevisions?.['node-data-1'];
    expect(typeof rev1).toBe('string');

    // Agent MERGE_NODE_DATA on dataSchema without expectRev is refused as not-read
    const missingRev = await executeOnServer({
      canvasId: 'c1',
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'node-data-1', patch: { dataSchema: null } }],
        } as unknown as CanvasCommand,
      ],
      originator: { source: 'agent' },
    });
    expect(missingRev.conflicts?.[0]).toMatchObject({
      nodeId: 'node-data-1',
      reason: 'not-read',
    });

    // Reject schema mismatch or prohibited secret keys
    await expect(
      executeOnServer({
        canvasId: 'c1',
        commands: [
          {
            type: 'MERGE_NODE_DATA',
            patches: [
              {
                nodeId: 'node-data-1',
                expectRev: rev1,
                patch: { content: '{"repo": 123, "confirmed": true}' },
              },
            ],
          } as unknown as CanvasCommand,
        ],
        originator: { source: 'agent' },
      }),
    ).rejects.toThrow(/must be a string/);

    await expect(
      executeOnServer({
        canvasId: 'c1',
        commands: [
          {
            type: 'CREATE_NODES',
            nodes: [
              {
                nodeType: 'data',
                position: { x: 0, y: 0 },
                data: { content: '{"apiKey":"secret"}' },
              },
            ],
          } as unknown as CanvasCommand,
        ],
        originator: { source: 'agent' },
      }),
    ).rejects.toThrow(/prohibited secret field/);
  });
});
