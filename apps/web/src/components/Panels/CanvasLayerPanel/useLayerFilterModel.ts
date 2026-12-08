// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useMemo } from 'react';

import { useLayerFilterStore } from '@/store/layerFilterStore';

import { buildAvailableFilterKeys } from './layerFilterKey';
import { hasMissingFile } from '../../Nodes/missingFile';

import type { LayerFilterKey } from './layerFilterKey';
import type { OfficeFormat } from '@huabu/shared';

/**
 * The filter chips and missing-file switch both sidebar panels show, over the
 * node list they share. `extraNoteChip` adds the Note chip when the panel
 * also lists not-yet-imported Markdown files (Layers only).
 */
export function useLayerFilterModel(
  nodes: readonly { type?: string; data?: unknown }[],
  extraNoteChip = false,
) {
  const selectedKeys = useLayerFilterStore((s) => s.selectedKeys);
  const showMissingOnly = useLayerFilterStore((s) => s.showMissingOnly);
  const toggleKey = useLayerFilterStore((s) => s.toggleKey);
  const setShowMissingOnly = useLayerFilterStore((s) => s.setShowMissingOnly);
  const resetFilters = useLayerFilterStore((s) => s.resetFilters);

  // Only chips for types that exist on the canvas, in canonical order, so
  // toggling does not reshuffle the row. Office is split per format.
  const availableKeys = useMemo<LayerFilterKey[]>(() => {
    const presentTypes = new Set<string>();
    const presentOfficeFormats = new Set<OfficeFormat>();
    for (const n of nodes) {
      if (!n.type) continue;
      presentTypes.add(n.type);
      if (n.type === 'office') {
        const fmt = (n.data as { format?: unknown } | undefined)?.format;
        if (fmt === 'docx' || fmt === 'xlsx' || fmt === 'pptx') {
          presentOfficeFormats.add(fmt);
        }
      }
    }
    if (extraNoteChip) presentTypes.add('note');
    return buildAvailableFilterKeys(presentTypes, presentOfficeFormats);
  }, [nodes, extraNoteChip]);

  const missingNodeCount = useMemo(
    () =>
      nodes.reduce(
        (count, node) =>
          count + Number(hasMissingFile(node.data as Record<string, unknown>)),
        0,
      ),
    [nodes],
  );

  useEffect(() => {
    if (missingNodeCount === 0 && showMissingOnly) setShowMissingOnly(false);
  }, [missingNodeCount, setShowMissingOnly, showMissingOnly]);

  return {
    selectedKeys,
    showMissingOnly,
    toggleKey,
    setShowMissingOnly,
    resetFilters,
    availableKeys,
    missingNodeCount,
    isFilterActive: selectedKeys.size > 0 || showMissingOnly,
  };
}
