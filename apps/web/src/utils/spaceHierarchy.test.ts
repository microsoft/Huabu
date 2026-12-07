// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { spaceAncestorIds } from './spaceHierarchy';

describe('Space hierarchy presentation', () => {
  const summaries = {
    root: { parentSpaceId: null },
    child: { parentSpaceId: 'root' },
    leaf: { parentSpaceId: 'child' },
  };
  it('uses canonical ancestry, independent of the shortcut used to enter', () => {
    expect(spaceAncestorIds('leaf', summaries)).toEqual([
      'root',
      'child',
      'leaf',
    ]);
    expect(spaceAncestorIds('missing', summaries)).toEqual(['missing']);
  });
});
