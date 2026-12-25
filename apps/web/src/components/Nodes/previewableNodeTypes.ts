// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Node types that have an expanded preview. Kept apart from the preview
 * component registry so navigation helpers can ask the question without
 * importing every preview component.
 */
const PREVIEWABLE_NODE_TYPES = [
  'fileReference',
  'data',
  'frame',
  'note',
  'web',
  'pdf',
  'office',
  'image',
  'video',
  'sketch',
] as const;

export type PreviewableNodeType = (typeof PREVIEWABLE_NODE_TYPES)[number];

export const hasNodePreview = (nodeType: string): boolean =>
  (PREVIEWABLE_NODE_TYPES as readonly string[]).includes(nodeType);

const SEARCHABLE_PREVIEW_NODE_TYPES = [
  'frame',
  'fileReference',
  'note',
  'pdf',
  'office',
] as const satisfies readonly PreviewableNodeType[];

export const hasInPreviewSearch = (nodeType: string): boolean =>
  (SEARCHABLE_PREVIEW_NODE_TYPES as readonly string[]).includes(nodeType);
