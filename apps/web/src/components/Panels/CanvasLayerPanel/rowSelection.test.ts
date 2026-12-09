// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { computeRowSelection } from './rowSelection';

const visibleIds = ['a', 'b', 'c', 'd', 'e'];
const base = {
  shift: false,
  multi: false,
  anchor: null,
  visibleIds,
  currentSelected: [] as string[],
};

describe('computeRowSelection', () => {
  it('selects only the clicked row and anchors on it', () => {
    expect(computeRowSelection({ ...base, id: 'c' })).toEqual({
      targetIds: ['c'],
      nextAnchor: 'c',
    });
  });

  it('toggles a row with Cmd/Ctrl and moves the anchor to it', () => {
    const add = computeRowSelection({
      ...base,
      id: 'c',
      multi: true,
      currentSelected: ['a'],
    });
    expect(add).toEqual({ targetIds: ['a', 'c'], nextAnchor: 'c' });
    const remove = computeRowSelection({
      ...base,
      id: 'a',
      multi: true,
      currentSelected: ['a', 'c'],
    });
    expect(remove).toEqual({ targetIds: ['c'], nextAnchor: 'a' });
  });

  it('replaces the selection with the range on Shift and keeps the anchor', () => {
    expect(
      computeRowSelection({
        ...base,
        id: 'b',
        shift: true,
        anchor: 'd',
        currentSelected: ['a'],
      }),
    ).toEqual({ targetIds: ['b', 'c', 'd'], nextAnchor: 'd' });
  });

  it('adds the range to the selection on Shift+Cmd/Ctrl', () => {
    expect(
      computeRowSelection({
        ...base,
        id: 'c',
        shift: true,
        multi: true,
        anchor: 'b',
        currentSelected: ['a'],
      }).targetIds,
    ).toEqual(['a', 'b', 'c']);
  });

  it('restarts at the clicked row when the anchor is no longer visible', () => {
    expect(
      computeRowSelection({
        ...base,
        id: 'c',
        shift: true,
        anchor: 'gone',
      }),
    ).toEqual({ targetIds: ['c'], nextAnchor: 'c' });
  });
});
