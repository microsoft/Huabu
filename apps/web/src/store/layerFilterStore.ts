// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The type chips and "missing files only" switch shared by the Layers and
 * Topics panels. Both panels list the same nodes, so one filter narrows both;
 * the chips also narrow the canvas-wide search request, so the filter lives
 * here rather than in either panel.
 */

import { create } from 'zustand';

import { isOfficeFilterKey } from '@/components/Panels/CanvasLayerPanel/layerFilterKey';

import useCanvasStore from './canvasStore';
import { useSearchStore } from './searchStore';

import type { LayerFilterKey } from '@/components/Panels/CanvasLayerPanel/layerFilterKey';
import type { CanvasNodeType } from '@huabu/shared';

interface LayerFilterState {
  /** Type whitelist; empty means no explicit type constraint. */
  selectedKeys: ReadonlySet<LayerFilterKey>;
  showMissingOnly: boolean;
  toggleKey: (key: LayerFilterKey) => void;
  setShowMissingOnly: (value: boolean) => void;
  /** Drop every type chip and the missing-file switch. */
  resetFilters: () => void;
}

/**
 * The server filters search by node type only, so the Office sub-format keys
 * (`office:docx|xlsx|pptx`) collapse back to `office`: selecting only "Word"
 * still returns matching Excel and PowerPoint nodes in search results.
 */
function mirrorToSearch(keys: ReadonlySet<LayerFilterKey>) {
  const types = new Set<CanvasNodeType>();
  for (const key of keys) types.add(isOfficeFilterKey(key) ? 'office' : key);
  useSearchStore.getState().setNodeTypes([...types]);
}

export const useLayerFilterStore = create<LayerFilterState>((set, get) => ({
  selectedKeys: new Set(),
  showMissingOnly: false,
  toggleKey: (key) => {
    const next = new Set(get().selectedKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    set({ selectedKeys: next });
    mirrorToSearch(next);
  },
  setShowMissingOnly: (showMissingOnly) => set({ showMissingOnly }),
  resetFilters: () => {
    set({ selectedKeys: new Set(), showMissingOnly: false });
    mirrorToSearch(new Set());
  },
}));

// The chips offered are the types present in the current Space, so a filter
// left over from another Space could hide everything with nothing to clear it.
let lastCanvasId = useCanvasStore.getState().canvasId;
useCanvasStore.subscribe((state) => {
  if (state.canvasId === lastCanvasId) return;
  lastCanvasId = state.canvasId;
  useLayerFilterStore.getState().resetFilters();
});
