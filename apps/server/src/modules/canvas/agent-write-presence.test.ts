// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  createAgentWritePresence,
  isHeadingOnlyBody,
  shortAgentName,
} from './agent-write-presence.js';
import { createCanvasPresenceHub } from './canvas-presence.js';

import type {
  CanvasCommand,
  CanvasNodeId,
  CanvasPresenceEventData,
} from '@huabu/shared';

function setup() {
  const hub = createCanvasPresenceHub({ createPublicId: () => 'agent-1' });
  const events: CanvasPresenceEventData[] = [];
  hub.subscribe('space:c1', 'page-a', (event) => events.push(event));
  const presence = createAgentWritePresence(
    hub,
    (canvasId) => `space:${canvasId}`,
  );
  return { hub, events, presence };
}

const applied = (command: CanvasCommand) => ({ command, applied: true });

const createNotes = (
  ...notes: Array<{ id: CanvasNodeId; content?: string }>
): CanvasCommand => ({
  type: 'CREATE_NODES',
  nodes: notes.map(({ id, content }) => ({
    id,
    nodeType: 'note' as const,
    position: { x: 0, y: 0 },
    data: content === undefined ? {} : { content },
  })),
});

const fill = (
  nodeId: CanvasNodeId,
  patch: Record<string, unknown>,
): CanvasCommand => ({
  type: 'MERGE_NODE_DATA',
  patches: [{ nodeId, patch }],
});

/** The Agent as the hub shows it now, or undefined when it is not shown. */
function shown(hub: ReturnType<typeof createCanvasPresenceHub>) {
  return hub.snapshot('space:c1').find((page) => page.kind === 'agent');
}

describe('isHeadingOnlyBody', () => {
  it('takes nothing or one heading line as a placeholder', () => {
    expect(isHeadingOnlyBody(undefined)).toBe(true);
    expect(isHeadingOnlyBody('')).toBe(true);
    expect(isHeadingOnlyBody('\n  \n')).toBe(true);
    expect(isHeadingOnlyBody('## Plan\n')).toBe(true);
    expect(isHeadingOnlyBody('\n# 标题\n\n')).toBe(true);
  });

  it('takes anything more as a body', () => {
    expect(isHeadingOnlyBody('## Plan\n\nFirst step')).toBe(false);
    expect(isHeadingOnlyBody('Just a sentence')).toBe(false);
    expect(isHeadingOnlyBody('#hashtag')).toBe(false);
    expect(isHeadingOnlyBody('## A\n## B')).toBe(false);
    expect(isHeadingOnlyBody(42)).toBe(false);
  });

  it('reads a heading marker followed by a great many spaces at once', () => {
    const spaces = ' '.repeat(200_000);
    const started = performance.now();
    expect(isHeadingOnlyBody(`##${spaces}`)).toBe(false);
    expect(isHeadingOnlyBody(`##${spaces}Plan`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('shortAgentName', () => {
  it('drops the device a default alias ends with, and nothing else', () => {
    expect(shortAgentName('GitHub Copilot (studio.local: darwin arm64)')).toBe(
      'GitHub Copilot',
    );
    expect(shortAgentName('Claude')).toBe('Claude');
    expect(shortAgentName('My (favourite) agent')).toBe('My (favourite) agent');
    expect(shortAgentName('(only a device)')).toBe('(only a device)');
    expect(shortAgentName('  Codex  (mac)  ')).toBe('Codex');
    expect(shortAgentName('A (b (c))')).toBe('A (b (c))');
    const started = performance.now();
    expect(shortAgentName(`Claude${' '.repeat(200_000)}x`)).toMatch(/^Claude/);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('agent write presence', () => {
  it('shows a heading-only Note as being written and holds the lock on it', () => {
    const { hub, events, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude (studio.local: darwin arm64)');
    expect(shown(hub)).toBeUndefined();

    presence.recordWrites('c1', 't1', [
      applied(
        createNotes({ id: 'node-1', content: '## Plan' }, { id: 'node-2' }),
      ),
    ]);

    expect(shown(hub)).toMatchObject({
      kind: 'agent',
      label: 'Claude',
      pointer: null,
      editingNodeIds: ['node-1', 'node-2'],
      revisingNodeIds: [],
    });
    expect(events).toEqual([
      { op: 'update', page: expect.objectContaining({ pageId: 'agent-1' }) },
    ]);
  });

  it('moves a Note to "may still change" when its body arrives', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(
        createNotes({ id: 'node-1', content: '## Plan' }, { id: 'node-2' }),
      ),
    ]);

    // A title alone is not the body.
    presence.recordWrites('c1', 't1', [
      applied(fill('node-1', { label: 'Plan' })),
    ]);
    expect(shown(hub)?.editingNodeIds).toEqual(['node-1', 'node-2']);

    presence.recordWrites('c1', 't1', [
      applied(fill('node-1', { content: '## Plan\n\nFirst step' })),
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: ['node-2'],
      revisingNodeIds: ['node-1'],
    });
  });

  it('shows a Note created whole, and a node it rewrites or moves, as "may still change"', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: 'A finished sentence.' })),
      applied(fill('node-existing', { content: 'Rewritten' })),
      applied({
        type: 'SET_NODE_GEOMETRY',
        items: [{ nodeId: 'node-moved', position: { x: 1, y: 2 } }],
      }),
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: [],
      revisingNodeIds: ['node-1', 'node-existing', 'node-moved'],
    });
  });

  it('shows an Image created without a source as being generated until the source arrives', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied({
        type: 'CREATE_NODES',
        nodes: [
          {
            id: 'node-pending',
            nodeType: 'image',
            position: { x: 0, y: 0 },
            size: { width: 300, height: 200 },
            data: { label: 'A fox at dawn' },
          },
          {
            id: 'node-ready',
            nodeType: 'image',
            position: { x: 400, y: 0 },
            data: { src: 'art_fox.png' },
          },
        ],
      }),
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: ['node-pending'],
      revisingNodeIds: ['node-ready'],
    });

    // A new title is not the image; the source is.
    presence.recordWrites('c1', 't1', [
      applied(fill('node-pending', { label: 'A fox at dusk' })),
    ]);
    expect(shown(hub)?.editingNodeIds).toEqual(['node-pending']);
    presence.recordWrites('c1', 't1', [
      applied(fill('node-pending', { src: 'art_fox.png' })),
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: [],
      revisingNodeIds: ['node-ready', 'node-pending'],
    });
  });

  it('ignores a command that was not applied and forgets a deleted node', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
      { command: fill('node-1', { content: 'Body' }), applied: false },
      { command: fill('node-other', { content: 'Body' }), applied: false },
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: ['node-1'],
      revisingNodeIds: [],
    });

    presence.recordWrites('c1', 't1', [
      applied({ type: 'DELETE_NODES', nodeIds: ['node-1'] }),
    ]);
    expect(shown(hub)).toMatchObject({
      editingNodeIds: [],
      revisingNodeIds: [],
    });
  });

  it('removes everything when the turn ends, once', () => {
    const { hub, events, presence } = setup();
    const finish = presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
    ]);
    finish();
    finish();

    expect(shown(hub)).toBeUndefined();
    expect(events.at(-1)).toEqual({ op: 'leave', pageId: 'agent-1' });
    expect(events.filter((event) => event.op === 'leave')).toHaveLength(1);

    // A write after the turn is not shown.
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-2', content: '## Late' })),
    ]);
    expect(shown(hub)).toBeUndefined();
  });

  it('shows nothing for a thread without a registered turn, or another Space', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 'other-thread', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
    ]);
    presence.recordWrites('c2', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
    ]);
    expect(shown(hub)).toBeUndefined();
  });

  it('keeps a placeholder being written when a later patch for it in the same command leaves its body out', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
      // Only the last patch for a node is applied; the body is not written.
      applied({
        type: 'MERGE_NODE_DATA',
        patches: [
          { nodeId: 'node-1', patch: { content: '## Plan\n\nFirst step' } },
          { nodeId: 'node-1', patch: { label: 'Plan' } },
        ],
      }),
    ]);
    expect(shown(hub)?.editingNodeIds).toEqual(['node-1']);
  });

  it('shows nodes the turn aligned, spread apart or moved into a Frame as "may still change"', () => {
    const { hub, presence } = setup();
    presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied({
        type: 'ALIGN_NODES',
        nodeIds: ['node-1', 'node-2'],
        direction: 'left',
      }),
      applied({
        type: 'DISTRIBUTE_NODES',
        nodeIds: ['node-3', 'node-4', 'node-5'],
      }),
      applied({ type: 'SET_NODE_PARENT', nodeIds: ['node-6'], parentId: null }),
    ]);
    expect(shown(hub)?.revisingNodeIds).toEqual([
      'node-1',
      'node-2',
      'node-3',
      'node-4',
      'node-5',
      'node-6',
    ]);
  });

  it('keeps the turns of two Workspaces apart when their Space and thread share ids', () => {
    const hub = createCanvasPresenceHub({ createPublicId: () => 'agent-1' });
    let workspace = 'w1';
    const presence = createAgentWritePresence(
      hub,
      (canvasId) => `${workspace}:${canvasId}`,
    );
    const agentIn = (spaceKey: string) =>
      hub.snapshot(spaceKey).find((page) => page.kind === 'agent');
    const endFirst = presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
    ]);
    workspace = 'w2';
    presence.beginTurn('c1', 't1', 'Codex');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-2', content: '## Other' })),
    ]);
    expect(agentIn('w1:c1')).toMatchObject({
      label: 'Claude',
      editingNodeIds: ['node-1'],
    });
    expect(agentIn('w2:c1')).toMatchObject({
      label: 'Codex',
      editingNodeIds: ['node-2'],
    });
    workspace = 'w1';
    endFirst();
    expect(agentIn('w1:c1')).toBeUndefined();
    expect(agentIn('w2:c1')).toBeDefined();
  });

  it('keeps the entry until the last overlapping turn of a thread ends', () => {
    const { hub, presence } = setup();
    const first = presence.beginTurn('c1', 't1', 'Claude');
    const second = presence.beginTurn('c1', 't1', 'Claude');
    presence.recordWrites('c1', 't1', [
      applied(createNotes({ id: 'node-1', content: '## Plan' })),
    ]);
    first();
    expect(shown(hub)).toBeDefined();
    second();
    expect(shown(hub)).toBeUndefined();
  });
});
