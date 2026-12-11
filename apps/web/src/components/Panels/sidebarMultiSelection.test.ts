// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { usePanelStore } from '@/store/panelStore';

import {
  filterDeletableSidebarNodeIds,
  resolveOrderedSidebarBatchIds,
  resolveSidebarMultiSelection,
  useSidebarSelectionStore,
} from './sidebarMultiSelection';

import type { Node } from '@xyflow/react';

function makeNode(
  id: string,
  options: { type?: string; parentId?: string } = {},
): Node {
  return {
    id,
    type: options.type ?? 'note',
    parentId: options.parentId,
    position: { x: 0, y: 0 },
    data: { label: id },
  };
}

describe('sidebarMultiSelection', () => {
  it('selects only the clicked row and anchors on it without modifiers', () => {
    expect(
      resolveSidebarMultiSelection({
        orderedVisibleIds: ['a', 'b', 'c'],
        currentSelectedIds: ['a'],
        anchorId: 'a',
        clickedId: 'c',
        shiftKey: false,
        modKey: false,
      }),
    ).toEqual({ selectedIds: ['c'], anchorId: 'c' });
  });

  it('toggles items and updates anchor on Cmd/Ctrl+Click', () => {
    const visible = ['a', 'b', 'c', 'd'];

    const added = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: ['a'],
      anchorId: 'a',
      clickedId: 'c',
      shiftKey: false,
      modKey: true,
    });
    expect(added).toEqual({ selectedIds: ['a', 'c'], anchorId: 'c' });

    const removed = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: added.selectedIds,
      anchorId: added.anchorId,
      clickedId: 'a',
      shiftKey: false,
      modKey: true,
    });
    expect(removed).toEqual({ selectedIds: ['c'], anchorId: 'a' });
  });

  it('extends contiguous visible ranges and preserves anchor on Shift+Click', () => {
    const visible = ['a', 'b', 'c', 'd', 'e'];

    const forward = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: ['b'],
      anchorId: 'b',
      clickedId: 'd',
      shiftKey: true,
      modKey: false,
    });
    expect(forward).toEqual({ selectedIds: ['b', 'c', 'd'], anchorId: 'b' });

    // Re-extending from preserved anchor 'b' upward to 'a'.
    const backward = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: forward.selectedIds,
      anchorId: forward.anchorId,
      clickedId: 'a',
      shiftKey: true,
      modKey: false,
    });
    expect(backward).toEqual({ selectedIds: ['a', 'b'], anchorId: 'b' });

    // Additive Shift+Cmd/Ctrl+Click keeps prior items outside the new range.
    const additive = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: ['a'],
      anchorId: 'c',
      clickedId: 'e',
      shiftKey: true,
      modKey: true,
    });
    expect(additive).toEqual({
      selectedIds: ['a', 'c', 'd', 'e'],
      anchorId: 'c',
    });

    // Off-screen anchor falls back to single selection on clicked row.
    const missingAnchor = resolveSidebarMultiSelection({
      orderedVisibleIds: visible,
      currentSelectedIds: ['hidden'],
      anchorId: 'hidden',
      clickedId: 'd',
      shiftKey: true,
      modKey: false,
    });
    expect(missingAnchor).toEqual({ selectedIds: ['d'], anchorId: 'd' });
  });

  it('orders batch drag payloads by visible order first and preserves hidden selected items', () => {
    expect(
      resolveOrderedSidebarBatchIds(
        ['c', 'a', 'b'],
        new Set(['b', 'hidden-1', 'c']),
        'b',
      ),
    ).toEqual(['c', 'b', 'hidden-1']);

    // Dragging an unselected row drags only that row.
    expect(
      resolveOrderedSidebarBatchIds(['a', 'b', 'c'], new Set(['a', 'b']), 'c'),
    ).toEqual(['c']);
  });

  it('filters candidate IDs down to live Space nodes for deletion', () => {
    const nodes = [
      makeNode('root-note'),
      makeNode('open-frame', { type: 'frame' }),
      makeNode('child-in-open-frame', { parentId: 'open-frame' }),
    ];

    expect(
      filterDeletableSidebarNodeIds(nodes, [
        'root-note',
        'child-in-open-frame',
        'missing-node',
      ]),
    ).toEqual(['root-note', 'child-in-open-frame']);
  });

  it('prunes deleted Studio selection members and resets on Studio enter/exit', () => {
    const store = useSidebarSelectionStore.getState();
    store.setSelection('space-1', ['a', 'b'], 'b');
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual(['a', 'b']);

    // Partial deletion keeps surviving members.
    store.pruneToNodeIds('space-1', new Set(['a']));
    expect(useSidebarSelectionStore.getState()).toMatchObject({
      canvasId: 'space-1',
      selectedIds: ['a'],
      anchorId: null,
    });

    // Deleting the final selected member exits the explicit selection session.
    store.pruneToNodeIds('space-1', new Set());
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();

    // Entering and exiting Studio clears any transient Studio selection.
    usePanelStore.setState({ isStudio: false });
    store.setSelection('space-1', ['a', 'b'], 'a');
    usePanelStore.getState().enterStudio({ openSidebar: true });
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();

    store.setSelection('space-1', ['a', 'b'], 'a');
    usePanelStore.getState().exitStudio();
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();
  });
});
