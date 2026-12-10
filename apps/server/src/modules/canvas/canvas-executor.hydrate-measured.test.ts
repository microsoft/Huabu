// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { measuredSizeKey } from '@huabu/shared/canvas-engine';

import { hydrateCanvasNodes } from './canvas-executor.js';

import type { CanvasNode } from '@huabu/shared/canvas-engine';

function spacePreview(extra: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id: 'sp',
    type: 'spacePreview',
    position: { x: 0, y: 0 },
    style: { width: 400 },
    data: { type: 'spacePreview', label: 'Space' },
    ...extra,
  } as CanvasNode;
}

function withBox(node: CanvasNode, key?: string): CanvasNode {
  return {
    ...node,
    data: {
      ...node.data,
      measuredSize: {
        width: 400,
        height: 100,
        measuredFor: key ?? measuredSizeKey(node),
      },
    },
  };
}

describe('hydrateCanvasNodes reported box', () => {
  it('gives a node with a valid stored box the measured it lost', () => {
    const [node] = hydrateCanvasNodes(new Map(), [withBox(spacePreview())]);
    expect(node.measured).toEqual({ width: 400, height: 100 });
  });

  it('keeps a live measured height', () => {
    const live = withBox(
      spacePreview({ measured: { width: 400, height: 105 } }),
    );
    const [node] = hydrateCanvasNodes(new Map(), [live]);
    expect(node.measured).toEqual({ width: 400, height: 105 });
  });

  it('ignores a stored box measured for something else', () => {
    const [node] = hydrateCanvasNodes(new Map(), [
      withBox(spacePreview(), '0:stale:400'),
    ]);
    expect(node.measured).toBeUndefined();
  });

  it('does not measure a node whose height is not renderer-owned', () => {
    const [node] = hydrateCanvasNodes(new Map(), [
      withBox(spacePreview({ type: 'image' })),
    ]);
    expect(node.measured).toBeUndefined();
  });
});
