// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { CANVAS_NODE_TYPES, spaceHierarchyParamsSchema } from '@huabu/shared';
import { COMMAND_META } from '@huabu/shared/canvas-engine';

import { space } from '../storage/index.js';

interface StoredNode {
  id?: string;
  type?: string;
  parentId?: string;
  data?: Record<string, unknown>;
}

function storedNodes(nodes: readonly unknown[]): StoredNode[] {
  return nodes.filter(
    (node): node is StoredNode => typeof node === 'object' && node !== null,
  );
}

export class CanvasWritePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanvasWritePolicyError';
  }
}

/** Formal entries are removed only by explicit Space lifecycle operations. */
export async function assertChildSpaceEntriesAllowed(
  canvasId: string,
  previousNodes: readonly unknown[],
  nodes: readonly unknown[],
): Promise<void> {
  const byId = new Map(storedNodes(nodes).map((node) => [node.id, node]));
  for (const previous of storedNodes(previousNodes)) {
    const target = previewTarget(previous);
    if (
      !target ||
      !spaceHierarchyParamsSchema.shape.canvasId.safeParse(target).success
    )
      continue;
    const next = byId.get(previous.id);
    if (next && previewTarget(next) === target) continue;
    const child = await space(target).read();
    if (
      child?.parentSpaceId === canvasId &&
      child.parentEntryNodeId === previous.id
    ) {
      throw new CanvasWritePolicyError(
        'A child Space entry cannot be removed or retargeted. Use Delete Space (with confirmation) or Change parent.',
      );
    }
  }
}

function previewTarget(node: StoredNode): string | null {
  return node.type === 'spacePreview' &&
    typeof node.data?.targetCanvasId === 'string' &&
    node.data.targetCanvasId.length > 0
    ? node.data.targetCanvasId
    : null;
}

/** Validate supplied discriminators without tightening the loose full-state shape. */
export function assertCurrentCanvasNodeTypes(nodes: readonly unknown[]): void {
  if (
    storedNodes(nodes).some((node) =>
      [node.type, node.data?.type].some(
        (type) =>
          type !== undefined &&
          !(CANVAS_NODE_TYPES as readonly unknown[]).includes(type),
      ),
    )
  ) {
    throw new CanvasWritePolicyError('Unsupported canvas node type');
  }
}

/** Preflight the full command registry before any batch I/O. */
export function assertCurrentCanvasCommands(
  commands: readonly unknown[],
): void {
  for (const input of commands) {
    const type = (input as { type?: unknown })?.type;
    if (
      typeof type !== 'string' ||
      !Object.prototype.hasOwnProperty.call(COMMAND_META, type)
    )
      throw new CanvasWritePolicyError('Unsupported canvas command type');
  }
}
