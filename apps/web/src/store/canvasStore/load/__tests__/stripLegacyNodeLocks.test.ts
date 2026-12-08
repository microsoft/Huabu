// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { stripLegacyNodeLocks } from '../stripLegacyNodeLocks';

import type { Node } from '@xyflow/react';

function node(overrides: Partial<Node> & { id: string }): Node {
  return {
    type: 'note',
    position: { x: 0, y: 0 },
    data: {},
    ...overrides,
  } as Node;
}

describe('stripLegacyNodeLocks', () => {
  it('returns the same array when no node carries lock state', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b', draggable: false })];
    expect(stripLegacyNodeLocks(nodes)).toBe(nodes);
  });

  it('frees a node that was locked: field, draggability and nopan class', () => {
    const locked = node({
      id: 'a',
      draggable: false,
      className: 'foo nopan',
      data: { label: 'A', locked: true },
    });
    const [freed] = stripLegacyNodeLocks([locked]);
    expect(freed.data).toEqual({ label: 'A' });
    expect(freed.draggable).toBeUndefined();
    expect(freed.className).toBe('foo');
  });

  it('strips nopan that unlocking left behind with locked: false', () => {
    const [freed] = stripLegacyNodeLocks([
      node({
        id: 'a',
        className: 'foo nopan',
        draggable: false,
        data: { locked: false },
      }),
    ]);
    expect(freed.className).toBe('foo');
    // Not locked: a draggable: false that something else set stays.
    expect(freed.draggable).toBe(false);
  });

  it('drops an empty class list rather than leaving an empty string', () => {
    const [freed] = stripLegacyNodeLocks([
      node({ id: 'a', className: 'nopan', data: { locked: true } }),
    ]);
    expect('className' in freed).toBe(false);
  });

  it('frees a descendant that a locked Frame had pinned', () => {
    const child = node({
      id: 'c',
      parentId: 'f',
      draggable: false,
      data: { __dragDisabledByFrameLock: true },
    });
    const [freed] = stripLegacyNodeLocks([child]);
    expect(freed.data).toEqual({});
    expect(freed.draggable).toBeUndefined();
    expect(freed.parentId).toBe('f');
  });

  it('drops an explicit false marker but keeps an independent draggable: false', () => {
    const [cleaned] = stripLegacyNodeLocks([
      node({
        id: 'c',
        parentId: 'f',
        draggable: false,
        data: { __dragDisabledByFrameLock: false },
      }),
    ]);
    expect(cleaned.data).toEqual({});
    expect(cleaned.draggable).toBe(false);
  });

  it('forgets an explicit locked: false without touching anything else', () => {
    const [cleaned] = stripLegacyNodeLocks([
      node({ id: 'a', draggable: false, data: { locked: false, label: 'A' } }),
    ]);
    expect(cleaned.data).toEqual({ label: 'A' });
    // Not locked, so a draggable: false that something else set stays.
    expect(cleaned.draggable).toBe(false);
  });

  it('leaves unrelated nodes in the same list untouched', () => {
    const plain = node({ id: 'p', draggable: false });
    const result = stripLegacyNodeLocks([
      plain,
      node({ id: 'a', data: { locked: true } }),
    ]);
    expect(result[0]).toBe(plain);
  });
});
