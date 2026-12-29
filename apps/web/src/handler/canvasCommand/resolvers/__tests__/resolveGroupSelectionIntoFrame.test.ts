// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  executeCanvasCommands,
  getAbsolutePosition,
} from '@huabu/shared/canvas-engine';

import { resolveUiIntent } from '../../uiIntent';

import type { Node } from '@xyflow/react';

describe('GROUP_SELECTION_INTO_FRAME', () => {
  it.each([
    ['siblings in an offset Frame', 'outer', 'outer', 'outer'],
    ['nodes in different Frames', 'outer', 'other', undefined],
    ['root nodes', undefined, undefined, undefined],
  ])('preserves hierarchy and canvas positions for %s', (_, a, b, parent) => {
    const start: Node[] = [
      ...['outer', 'other'].map((id, index) => ({
        id,
        type: 'frame',
        position: { x: 300 + index * 1000, y: 400 },
        style: { width: 800, height: 500 },
        data: { sizing: 'manual', layoutMode: 'free' },
      })),
      ...[a, b].map((parentId, index) => ({
        id: index === 0 ? 'a' : 'b',
        type: 'note',
        position: { x: 100 + index * 300, y: 150 },
        style: { width: 200, height: 140 },
        data: {},
        parentId,
        selected: true,
      })),
    ];
    const { commands } = resolveUiIntent(
      { type: 'GROUP_SELECTION_INTO_FRAME' },
      { nodes: start, edges: [] },
    );
    const { nodes } = executeCanvasCommands(
      { source: 'ui', commands },
      { nodes: start, edges: [], canvasId: 'group-test' },
    ).writeResult;

    const group = nodes.find((node) => node.type === 'frame' && node.selected);
    expect(group).toBeDefined();
    expect(group?.parentId).toBe(parent);
    for (const id of ['a', 'b']) {
      expect(nodes.find((node) => node.id === id)?.parentId).toBe(group?.id);
      expect(getAbsolutePosition(nodes, id)).toEqual(
        getAbsolutePosition(start, id),
      );
    }
  });
});
