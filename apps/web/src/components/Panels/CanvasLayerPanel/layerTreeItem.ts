// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { DataSourceTreeItem } from './types';

/**
 * Compare two tree items by the fields actually consumed by the layer
 * tree's rows. Crucially this ignores `selected` and other non-visible
 * node fields so we can reuse the cached item ref whenever the only
 * change was a selection toggle.
 */
export const isSameTreeItem = (
  a: DataSourceTreeItem,
  b: DataSourceTreeItem,
): boolean => {
  if (a.depth !== b.depth) return false;
  const an = a.node;
  const bn = b.node;
  if (an.type !== bn.type) return false;
  if (an.parentId !== bn.parentId) return false;
  if (an.data.label !== bn.data.label) return false;
  // A Space shortcut's row text comes from its target Space.
  if (an.data.targetCanvasId !== bn.data.targetCanvasId) return false;
  if (an.data.locked !== bn.data.locked) return false;
  if (an.data.contentMissing !== bn.data.contentMissing) return false;
  if (an.data.artifactMissing !== bn.data.artifactMissing) return false;
  // SketchIcon depends on these references; reuse cached item when they
  // are reference-equal (the sketch store updates immutably).
  if (an.data.strokes !== bn.data.strokes) return false;
  if (an.data.initialSize !== bn.data.initialSize) return false;
  // Question nodes drive a status dot — invalidate the cached item
  // whenever any of the visible status fields change so the row
  // re-renders. Non-question nodes hit only the cheap equality checks
  // above thanks to the short-circuit on `type`.
  if (an.type === 'question') {
    if (an.data.status !== bn.data.status) return false;
    if (an.data.viewed !== bn.data.viewed) return false;
    if (an.data.errorMessage !== bn.data.errorMessage) return false;
  }
  return true;
};
