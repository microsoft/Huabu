// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  markTouches,
  recordedSources,
  seenKey,
  unseenMarkGroups,
  unseenMarks,
} from './unseenChanges';

import type { CanvasChangeRecord } from '@huabu/shared/canvas-engine';

const record = (patch: Partial<CanvasChangeRecord>): CanvasChangeRecord => ({
  id: 'change-1',
  kind: 'create',
  label: 'Created: Plan',
  nodeId: 'n1',
  revertDeltas: [],
  appliedFingerprint: 'f1',
  fingerprintKeys: ['content'],
  ...patch,
});

describe('unseenMarks', () => {
  it('projects nested marks onto visible Frames without consuming any records', () => {
    const marks = unseenMarks(
      {
        t: ['outer', 'inner', 'note', 'other'].map((nodeId) =>
          record({ nodeId }),
        ),
      },
      {},
    );
    const regions = new Map([
      ['outer', 'outer'],
      ['inner', 'outer'],
      ['note', 'outer'],
    ]);
    expect([...unseenMarkGroups(marks, regions)]).toEqual([
      ['outer', ['outer', 'inner', 'note']],
      ['other', ['other']],
    ]);
    expect(
      unseenMarkGroups(marks, new Map([['note', 'inner']])).get('inner'),
    ).toEqual(['inner', 'note']);
    expect([...unseenMarkGroups(marks, new Map()).keys()]).toEqual([
      'outer',
      'inner',
      'note',
      'other',
    ]);
  });
  it('marks nodes an Agent made or changed, not moves, deletions or edges', () => {
    const marks = unseenMarks(
      {
        t1: [
          record({}),
          record({ id: 'c2', kind: 'update', nodeId: 'n2' }),
          record({
            id: 'c3',
            kind: 'update',
            nodeId: 'n3',
            fingerprintKeys: [],
          }),
          record({ id: 'c4', kind: 'delete', nodeId: 'n4' }),
          record({ id: 'c5', kind: 'connect', nodeId: undefined }),
        ],
      },
      {},
    );
    expect([...marks.keys()]).toEqual(['n1', 'n2']);
    expect(marks.get('n1')).toEqual({
      sources: [{ threadId: 't1', kind: 'create', key: 'change-1@f1' }],
    });
    expect(marks.get('n2')?.sources[0]?.kind).toBe('update');
  });

  it('leaves out what was seen, until the node is changed again', () => {
    const first = record({});
    const seen = { t1: { n1: seenKey(first) } };
    expect(unseenMarks({ t1: [first] }, seen).size).toBe(0);
    // The record keeps its id when a later change is folded into it.
    const again = record({ appliedFingerprint: 'f2' });
    expect([...unseenMarks({ t1: [again] }, seen).keys()]).toEqual(['n1']);
    // Seeing is per conversation.
    expect(unseenMarks({ t2: [first] }, seen).size).toBe(1);
  });

  it('keeps each conversation that touched a node as its own source', () => {
    const byThread = {
      t1: [record({ id: 'c1', kind: 'update' })],
      t2: [record({ id: 'c2' })],
    };
    const mark = unseenMarks(byThread, {}).get('n1');
    expect(mark).toEqual({
      sources: [
        { threadId: 't1', kind: 'update', key: 'c1@f1' },
        { threadId: 't2', kind: 'create', key: 'c2@f1' },
      ],
    });
    expect(mark && markTouches(mark, 't2')).toBe(true);
    expect(mark && markTouches(mark, 't3')).toBe(false);
    // Seeing one conversation's part leaves the other's.
    expect(
      unseenMarks(byThread, { t1: { n1: 'c1@f1' } }).get('n1')?.sources,
    ).toEqual([{ threadId: 't2', kind: 'create', key: 'c2@f1' }]);
  });

  it('judges a node a conversation holds several records for as one state', () => {
    const records = [
      record({ id: 'c1' }),
      record({ id: 'c2', kind: 'update', appliedFingerprint: 'f2' }),
    ];
    const mark = unseenMarks({ t1: records }, {}).get('n1');
    expect(mark?.sources).toEqual([
      { threadId: 't1', kind: 'create', key: 'c1@f1|c2@f2' },
    ]);
    // Seen as a whole, and unseen again when any of them moves on.
    const seen = { t1: { n1: 'c1@f1|c2@f2' } };
    expect(unseenMarks({ t1: records }, seen).size).toBe(0);
    expect(
      unseenMarks(
        { t1: [records[0]!, record({ id: 'c2', appliedFingerprint: 'f3' })] },
        seen,
      ).size,
    ).toBe(1);
  });
});

describe('recordedSources', () => {
  it('names the conversations whose pending records made or changed a node', () => {
    const byThread = {
      t1: [
        record({ id: 'c1', kind: 'update' }),
        record({ id: 'c2', kind: 'create' }),
      ],
      t2: [record({ id: 'c3', kind: 'update', fingerprintKeys: [] })],
      t3: [record({ id: 'c4', kind: 'update', nodeId: 'other' })],
      t4: [record({ id: 'c5', kind: 'update' })],
    };

    // A maker stays a maker; a move, and another node's record, name no one.
    expect(recordedSources(byThread, 'n1')).toEqual([
      { threadId: 't1', kind: 'create' },
      { threadId: 't4', kind: 'update' },
    ]);
    expect(recordedSources(byThread, 'none')).toEqual([]);
  });
});
