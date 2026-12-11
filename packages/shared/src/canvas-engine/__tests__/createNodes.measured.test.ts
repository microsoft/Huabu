// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, it, expect } from 'vitest';

import { executeCanvasCommands, measuredSizeKey } from '../index.js';

import type { CanvasCommand } from '../../types/canvas/index.js';
import type { MeasuredSizeHint } from '../../types/canvas/node.js';
import type { CanvasNode } from '../interfaces.js';

function create(
  nodeType: string,
  data: Record<string, unknown>,
  size: { width: number; height?: number } = { width: 400 },
) {
  const { writeResult } = executeCanvasCommands(
    {
      source: 'system',
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [{ id: 'n1', nodeType, data, position: { x: 0, y: 0 }, size }],
        } as unknown as CanvasCommand,
      ],
    },
    { nodes: [] as CanvasNode[], edges: [], canvasId: 'c1' },
  );
  return writeResult.nodes.find((node) => node.id === 'n1');
}

/** The hint a renderer would have reported for the node as created. */
function hintFor(
  nodeType: string,
  data: Record<string, unknown>,
  box: { width: number; height: number },
): MeasuredSizeHint {
  const probe = create(nodeType, data) as CanvasNode;
  return { ...box, measuredFor: measuredSizeKey(probe) };
}

describe('CREATE_NODES carries the reported box', () => {
  it('derives measured from a stored box that is still valid', () => {
    const data = { type: 'text', content: 'hello' };
    const measuredSize = hintFor('text', data, { width: 400, height: 100 });
    const node = create('text', { ...data, measuredSize });
    expect(node?.measured).toEqual({ width: 400, height: 100 });
  });

  it('ignores a stored box measured for other content', () => {
    const data = { type: 'text', content: 'hello' };
    const measuredSize = hintFor('text', data, { width: 400, height: 100 });
    const node = create('text', {
      ...data,
      content: 'changed',
      measuredSize,
    });
    expect(node?.measured).toBeUndefined();
  });

  it('leaves a node without a stored box unmeasured', () => {
    expect(
      create('text', { type: 'text', content: 'hi' })?.measured,
    ).toBeUndefined();
  });
});
