// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getQuestionNodeStatus } from '@huabu/shared';

import { space } from '../../storage/index.js';

import type { RouterWorker } from '@huabu/shared';

/** Most workers a router is shown; the rest are not candidates. */
const MAX_WORKERS = 20;

interface StoredNode {
  id: string;
  type?: string;
  data?: Record<string, unknown>;
}

/** An Agent Node of the Space that can receive a message. */
export interface SpaceWorker extends RouterWorker {
  nodeId: string;
}

/**
 * The Space's Agent Nodes as the router sees them, newest last so a long list
 * keeps the recent ones. Read when a message is decided, never cached: the
 * Space is the only truth about who is running.
 */
export async function readSpaceWorkers(
  canvasId: string,
): Promise<SpaceWorker[] | null> {
  const canvas = await space(canvasId).read();
  if (!canvas) return null;
  const agents = (canvas.state.nodes as StoredNode[])
    .filter(
      (node) =>
        node.type === 'question' &&
        typeof node.data?.threadId === 'string' &&
        node.data.threadId,
    )
    .slice(-MAX_WORKERS);
  // A node's label is part of its content record, not of the Space's structure.
  const records = await space(canvasId).nodes.readMany(
    agents.map((node) => node.id),
  );
  return agents.map((node) => {
    const label = records.get(node.id)?.record.label;
    return {
      nodeId: node.id,
      threadId: node.data?.threadId as string,
      title: label ? label.slice(0, 80) : 'Agent',
      status: getQuestionNodeStatus(node.data),
    };
  });
}
