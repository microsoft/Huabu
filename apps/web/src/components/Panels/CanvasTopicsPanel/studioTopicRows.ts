// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  compareTopicPositions,
  type StudioTopicGeometry,
} from './studioTopicGeometry';

import type { Node } from '@xyflow/react';

const EMPTY_RECTS = new Map<string, never>();

export interface StudioTopicRow {
  id: string;
  nodeId: string;
  depth: number;
  parentId?: string;
  attachmentCount: number;
  collapsed: boolean;
}

export interface StudioTopicAttachments {
  byAgent: ReadonlyMap<string, readonly string[]>;
  attached: ReadonlySet<string>;
}

export function projectStudioTopicAttachments(
  visible: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, Node>,
  attachmentsByAgent: ReadonlyMap<string, readonly string[]>,
  geometry?: StudioTopicGeometry,
): StudioTopicAttachments {
  const byAgent = new Map<string, string[]>();
  const attached = new Set<string>();
  for (const [id, nodeIds] of attachmentsByAgent) {
    if (!visible.has(id) || nodeById.get(id)?.type !== 'question') continue;
    const children = [...nodeIds]
      .filter((child) => visible.has(child))
      .sort((a, b) =>
        compareTopicPositions(geometry?.rects ?? EMPTY_RECTS, a, b),
      );
    byAgent.set(id, children);
    for (const child of children) attached.add(child);
  }
  return { byAgent, attached };
}

export function buildStudioTopicRows({
  canvasId,
  sectionId,
  nodeIds,
  nodeById,
  attachmentsByAgent,
  geometry,
  depth,
  isCollapsed,
  projection,
}: {
  canvasId: string;
  sectionId: string;
  nodeIds: readonly string[];
  nodeById: ReadonlyMap<string, Node>;
  attachmentsByAgent: ReadonlyMap<string, readonly string[]>;
  geometry?: StudioTopicGeometry;
  depth: number;
  isCollapsed: (agentId: string) => boolean;
  projection?: StudioTopicAttachments;
}): StudioTopicRow[] {
  const { byAgent, attached } =
    projection ??
    projectStudioTopicAttachments(
      new Set(nodeIds),
      nodeById,
      attachmentsByAgent,
      geometry,
    );
  const rows: StudioTopicRow[] = [];
  for (const id of nodeIds) {
    if (attached.has(id) || !nodeById.has(id)) continue;
    const children = byAgent.get(id) ?? [];
    const rowId = JSON.stringify([canvasId, sectionId, id]);
    const collapsed = children.length > 0 && isCollapsed(id);
    rows.push({
      id: rowId,
      nodeId: id,
      depth,
      attachmentCount: children.length,
      collapsed,
    });
    if (collapsed) continue;
    for (const child of children) {
      rows.push({
        id: JSON.stringify([canvasId, sectionId, id, child]),
        nodeId: child,
        depth: depth + 1,
        parentId: rowId,
        attachmentCount: 0,
        collapsed: false,
      });
    }
  }
  return rows;
}
