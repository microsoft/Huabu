// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { Node } from '@xyflow/react';

export interface PooledSpaceSaveBridge {
  hasUnsavedEdits: () => boolean;
  drainSaves: () => Promise<void>;
  preparePrimaryLoad?: (canvasId: string) => Promise<void> | undefined;
  discardSaves?: () => Promise<void>;
  getNodes?: (canvasId: string) => readonly Node[];
  adoptRemoteNodeContent?: (
    canvasId: string,
    nodeIds: string[],
  ) => Promise<unknown>;
}

const EMPTY_NODES: readonly Node[] = [];

let bridge: PooledSpaceSaveBridge | null = null;

export function registerPooledSpaceSaveBridge(
  next: PooledSpaceSaveBridge | null,
): void {
  bridge = next;
}

export function hasUnsavedPooledSpaceEdits(): boolean {
  return bridge?.hasUnsavedEdits() ?? false;
}

export async function drainPooledSpaceSaves(): Promise<void> {
  await bridge?.drainSaves();
}

export function preparePooledSpacePrimaryLoad(
  canvasId: string,
): Promise<void> | undefined {
  return bridge?.preparePrimaryLoad?.(canvasId);
}

export async function discardPooledSpaceSaves(): Promise<void> {
  await bridge?.discardSaves?.();
}

export function getPooledSpaceNodes(canvasId: string): readonly Node[] {
  return bridge?.getNodes?.(canvasId) ?? EMPTY_NODES;
}

export async function adoptPooledRemoteNodeContent(
  canvasId: string,
  nodeIds: string[],
): Promise<void> {
  await bridge?.adoptRemoteNodeContent?.(canvasId, nodeIds);
}
