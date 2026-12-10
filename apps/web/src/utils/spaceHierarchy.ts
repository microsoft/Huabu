// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { CanvasSummary } from '@huabu/shared';

type ParentSummary = Pick<CanvasSummary, 'parentSpaceId'>;
type LinkNode = { type?: string; data: Record<string, unknown> };

/** Compare identity only; geometry and content edits do not affect ownership. */
export function changedSpaceEntries<T extends LinkNode & { id: string }>(
  previous: readonly T[],
  next: readonly T[],
): T[] {
  const byId = new Map(next.map((node) => [node.id, node]));
  return previous.filter((node) => {
    if (node.type !== 'spacePreview') return false;
    const after = byId.get(node.id);
    return (
      after?.type !== 'spacePreview' ||
      after.data.targetCanvasId !== node.data.targetCanvasId
    );
  });
}

export function isVisibleWorldNode(
  node: LinkNode,
  canvasId: string,
  worldId: string | null,
  summaries: Record<string, ParentSummary | undefined>,
): boolean {
  if (canvasId !== worldId || node.type !== 'spacePreview') return true;
  const target = node.data.targetCanvasId;
  if (typeof target !== 'string') return true;
  const summary = summaries[target];
  return summary !== undefined && !summary.parentSpaceId;
}

/**
 * Display label for a node in list surfaces (layer / topics panels).
 * A Space shortcut owns no label of its own: its title is the target Space's
 * title, which lives in the workspace store, so `data.label` is empty.
 */
export function resolveNodeListLabel(
  node: LinkNode & { data: { label?: unknown } },
  spaceTitles: Record<string, string | null | undefined>,
  untitledSpace: string,
): string {
  if (node.type === 'spacePreview') {
    const target = node.data.targetCanvasId;
    return resolveSpaceTitle(
      typeof target === 'string' && Object.hasOwn(spaceTitles, target)
        ? spaceTitles[target]
        : undefined,
      untitledSpace,
    );
  }
  return typeof node.data.label === 'string' ? node.data.label : '';
}

/**
 * Canonical Space title fallback: a trimmed non-empty title, else the shared
 * "Untitled" copy (`spacePreview.untitledSpace`).
 */
export function resolveSpaceTitle(
  title: string | null | undefined,
  untitledSpace: string,
): string {
  return title?.trim() || untitledSpace;
}

export const REQUEST_DELETE_SPACE = 'huabu:request-delete-space';
export const REQUEST_REPARENT_SPACE = 'huabu:request-reparent-space';

export function spaceAncestorIds(
  canvasId: string,
  summaries: Record<string, ParentSummary | undefined>,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  let id: string | null = canvasId;
  while (id && !seen.has(id)) {
    seen.add(id);
    result.unshift(id);
    id = summaries[id]?.parentSpaceId ?? null;
  }
  return result;
}
