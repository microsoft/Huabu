// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  AGENT_SOURCES_LIMIT,
  extractCanvasChanges,
  keepAgentSources,
  readAgentSources,
  recordAgentSource,
  stampAgentSources,
} from '../index.js';

import type { CanvasNode } from '../interfaces.js';

function note(id: string, data: Record<string, unknown> = {}): CanvasNode {
  return { id, type: 'note', position: { x: 0, y: 0 }, data } as CanvasNode;
}

describe('agent sources', () => {
  it('stamps what a write made or changed and nothing it only moved', () => {
    const kept = note('kept', { content: 'a' });
    const edited = note('edited', { content: 'a' });
    const moved = note('moved', { content: 'a' });
    const after = stampAgentSources(
      [kept, edited, moved],
      [
        kept,
        { ...edited, data: { content: 'b' } },
        { ...moved, position: { x: 9, y: 9 } },
        note('made', { content: 'new' }),
      ],
      'thread-1',
      100,
    );

    expect(after[0]).toBe(kept);
    expect(readAgentSources(after[1].data)).toEqual([
      { threadId: 'thread-1', kind: 'update', at: 100 },
    ]);
    expect(readAgentSources(after[2].data)).toEqual([]);
    // A resize that pins an auto-height node changes who owns its height.
    const [resized] = stampAgentSources(
      [note('n', { content: 'a', heightMode: 'auto' })],
      [note('n', { content: 'a', heightMode: 'fixed' })],
      'thread-1',
      100,
    );
    expect(readAgentSources(resized.data)).toEqual([]);
    // So does a move inside a structured Frame, and a reorder.
    const [moved2] = stampAgentSources(
      [
        note('n', {
          content: 'a',
          trackKey: 'a0',
          frameColumn: 0,
          paintKey: 'a',
        }),
      ],
      [
        note('n', {
          content: 'a',
          trackKey: 'a1',
          frameColumn: 1,
          paintKey: 'b',
        }),
      ],
      'thread-1',
      100,
    );
    expect(readAgentSources(moved2.data)).toEqual([]);
    expect(readAgentSources(after[3].data)).toEqual([
      { threadId: 'thread-1', kind: 'create', at: 100 },
    ]);
  });

  it('takes the earlier sources from the stored node, never from the write', () => {
    const before = note('n', {
      content: 'a',
      agentSources: [{ threadId: 'thread-1', kind: 'create', at: 1 }],
    });
    const [after] = stampAgentSources(
      [before],
      [
        note('n', {
          content: 'b',
          agentSources: [{ threadId: 'forged', kind: 'create', at: 5 }],
        }),
      ],
      'thread-2',
      200,
    );

    expect(readAgentSources(after.data)).toEqual([
      { threadId: 'thread-2', kind: 'update', at: 200 },
      { threadId: 'thread-1', kind: 'create', at: 1 },
    ]);
  });

  it('leaves an Agent Node out of its own conversation', () => {
    const agent = {
      ...note('q', { threadId: 'thread-1', label: 'a' }),
      type: 'question',
    } as CanvasNode;
    const [own] = stampAgentSources(
      [agent],
      [{ ...agent, data: { ...agent.data, label: 'b' } }],
      'thread-1',
      1,
    );
    const [other] = stampAgentSources(
      [agent],
      [{ ...agent, data: { ...agent.data, label: 'b' } }],
      'thread-2',
      1,
    );

    expect(readAgentSources(own.data)).toEqual([]);
    expect(readAgentSources(other.data)).toHaveLength(1);
  });

  it('keeps a maker a maker, one entry per conversation, within the limit', () => {
    let sources = recordAgentSource([], 'thread-0', 'create', 0);
    sources = recordAgentSource(sources, 'thread-0', 'update', 1);
    expect(sources).toEqual([{ threadId: 'thread-0', kind: 'create', at: 1 }]);

    for (let i = 1; i <= AGENT_SOURCES_LIMIT + 3; i++)
      sources = recordAgentSource(sources, `thread-${i}`, 'update', i + 1);
    expect(sources).toHaveLength(AGENT_SOURCES_LIMIT);
    expect(sources[0].threadId).toBe(`thread-${AGENT_SOURCES_LIMIT + 3}`);
  });

  it('names the turn of the latest touch, and none when it is not known', () => {
    const before = note('n', { content: 'a' });
    const [first] = stampAgentSources(
      [before],
      [note('n', { content: 'b' })],
      'thread-1',
      1,
      'turn-3',
    );
    expect(readAgentSources(first.data)).toEqual([
      { threadId: 'thread-1', kind: 'update', at: 1, turn: 'turn-3' },
    ]);

    const [second] = stampAgentSources(
      [first],
      [{ ...first, data: { ...first.data, content: 'c' } }],
      'thread-1',
      2,
    );
    expect(readAgentSources(second.data)).toEqual([
      { threadId: 'thread-1', kind: 'update', at: 2 },
    ]);
  });

  it('undoes whatever a write did to the sources', () => {
    const stored = [{ threadId: 'thread-1', kind: 'create', at: 1 }];
    const kept = note('kept', { content: 'a', agentSources: stored });
    const forged = note('forged', { content: 'a', agentSources: stored });
    const erased = note('erased', { content: 'a', agentSources: stored });
    const plain = note('plain', { content: 'a' });
    const after = keepAgentSources(
      [kept, forged, erased, plain],
      [
        kept,
        note('forged', {
          content: 'b',
          agentSources: [{ threadId: 'other', kind: 'create', at: 9 }],
        }),
        note('erased', { content: 'b' }),
        note('plain', { content: 'a', agentSources: stored }),
        note('made', { content: 'new', agentSources: stored }),
      ],
    );

    expect(after[0]).toBe(kept);
    expect(after[1].data).toEqual({ content: 'b', agentSources: stored });
    expect(after[2].data).toEqual({ content: 'b', agentSources: stored });
    expect(after[3].data).toEqual({ content: 'a' });
    expect(after[4].data).toEqual({ content: 'new' });
  });

  it('reads only well-formed sources', () => {
    expect(
      readAgentSources({
        agentSources: [
          { threadId: 't', kind: 'update', at: 1 },
          { threadId: '', kind: 'update', at: 1 },
          { threadId: 't', kind: 'delete', at: 1 },
          null,
        ],
      }),
    ).toEqual([{ threadId: 't', kind: 'update', at: 1 }]);
    expect(readAgentSources({ agentSources: 'x' })).toEqual([]);
  });

  it('is not part of a change-review record', () => {
    const prev = note('n', { content: 'a' });
    const [next] = stampAgentSources(
      [prev],
      [note('n', { content: 'b' })],
      'thread-1',
      1,
    );
    const [record] = extractCanvasChanges([
      { type: 'REPLACE_NODE', prev, next },
    ]);

    expect(record.fingerprintKeys).toEqual(['content']);
    expect(JSON.stringify(record.revertDeltas)).not.toContain('agentSources');
  });
});
