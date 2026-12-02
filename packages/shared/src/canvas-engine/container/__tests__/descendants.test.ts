// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  getDescendantIds,
  getDescendantIdsOf,
  type NestableNode,
} from '../tree.js';

function node(id: string, parentId?: string): NestableNode {
  return { id, type: 'note', position: { x: 0, y: 0 }, data: {}, parentId };
}

// outer ─ inner ─ leaf        other ─ kid
//       └ sibling             loose
const nodes = [
  node('outer'),
  node('inner', 'outer'),
  node('leaf', 'inner'),
  node('sibling', 'outer'),
  node('other'),
  node('kid', 'other'),
  node('loose'),
];

describe('getDescendantIdsOf', () => {
  it('lists the descendants of every root, without the roots', () => {
    expect(
      getDescendantIdsOf(nodes, ['outer', 'other', 'loose']).sort(),
    ).toEqual(['inner', 'kid', 'leaf', 'sibling']);
  });

  it('lists a node once when one root is inside another', () => {
    const ids = getDescendantIdsOf(nodes, ['outer', 'inner']);
    expect([...ids].sort()).toEqual(['inner', 'leaf', 'sibling']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is empty for leaves, unknown ids and no roots', () => {
    expect(getDescendantIdsOf(nodes, ['leaf', 'loose', 'missing'])).toEqual([]);
    expect(getDescendantIdsOf(nodes, [])).toEqual([]);
  });

  it('agrees with getDescendantIds for a single root', () => {
    for (const { id } of nodes) {
      expect(getDescendantIdsOf(nodes, [id])).toEqual(
        getDescendantIds(nodes, id),
      );
    }
  });
});
