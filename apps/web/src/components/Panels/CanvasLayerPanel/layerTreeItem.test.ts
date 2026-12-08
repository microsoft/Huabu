// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { isSameTreeItem } from './layerTreeItem';

import type { DataSourceTreeItem } from './types';

function spaceItem(targetCanvasId: string): DataSourceTreeItem {
  return {
    id: 'space-1',
    depth: 0,
    node: {
      id: 'space-1',
      type: 'spacePreview',
      data: { label: '', targetCanvasId },
    },
  };
}

describe('isSameTreeItem', () => {
  it('reuses a Space shortcut row while it still points at the same Space', () => {
    expect(isSameTreeItem(spaceItem('a'), spaceItem('a'))).toBe(true);
  });

  it('does not reuse a Space shortcut row once it is retargeted', () => {
    // The row text is the target Space's title, so a cached row for Space A
    // must not stand in for the same shortcut now pointing at Space B.
    expect(isSameTreeItem(spaceItem('a'), spaceItem('b'))).toBe(false);
  });
});
