// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { noop, type CommandDefinition } from './types.js';
import { unframe, type NestableNode } from '../frame/index.js';

import type { CanvasCommand } from '../../index.js';

type Cmd = Extract<CanvasCommand, { type: 'DISSOLVE_FRAME' }>;

const dissolveFrame: CommandDefinition<Cmd> = {
  meta: {
    snapshot: 'yes',
    requiresEdgeReroute: true,
  },

  handler(cmd, state) {
    const frameId = cmd.frameId as string;
    const frame = state.nodes.find((n) => n.id === frameId);
    if (!frame) return noop(state, 'not-found');
    if (frame.type !== 'frame') return noop(state, 'invalid-target');

    const result = unframe(state.nodes as NestableNode[], state.edges, frameId);

    return {
      applied: true,
      nodes: result.nodes,
      edges: result.edges,
      deletedNodeIds: result.nodes.some((node) => node.id === frameId)
        ? []
        : [frameId],
    };
  },
};

export default dissolveFrame;
