// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';
import { create } from 'zustand';

import { hasUnlockedAncestry } from '@huabu/shared/canvas-engine';

import { isEditableTarget } from '@/hooks/shortcuts/isEditableTarget';

import type { Node } from '@xyflow/react';

export interface SidebarMultiSelectionInput {
  orderedVisibleIds: readonly string[];
  currentSelectedIds: readonly string[];
  anchorId: string | null;
  clickedId: string;
  shiftKey: boolean;
  modKey: boolean;
}

export interface SidebarMultiSelectionResult {
  selectedIds: string[];
  anchorId: string;
}

/**
 * Computes the next sidebar selection and range anchor for modifier clicks
 * (`Shift+Click`, `Cmd/Ctrl+Click`, `Shift+Cmd/Ctrl+Click`) over an ordered
 * list of currently visible node IDs.
 *
 * Shared by both `Layers` and `Topics` across Studio and Canvas modes.
 */
export function resolveSidebarMultiSelection({
  orderedVisibleIds,
  currentSelectedIds,
  anchorId,
  clickedId,
  shiftKey,
  modKey,
}: SidebarMultiSelectionInput): SidebarMultiSelectionResult {
  if (shiftKey && anchorId) {
    const anchorIdx = orderedVisibleIds.indexOf(anchorId);
    const clickIdx = orderedVisibleIds.indexOf(clickedId);
    if (anchorIdx === -1 || clickIdx === -1) {
      return {
        selectedIds: [clickedId],
        anchorId: clickedId,
      };
    }
    const [lo, hi] =
      anchorIdx <= clickIdx ? [anchorIdx, clickIdx] : [clickIdx, anchorIdx];
    const rangeIds = orderedVisibleIds.slice(lo, hi + 1);
    if (modKey) {
      const merged = new Set(currentSelectedIds);
      for (const id of rangeIds) {
        merged.add(id);
      }
      return {
        selectedIds: Array.from(merged),
        anchorId,
      };
    }
    return {
      selectedIds: Array.from(new Set(rangeIds)),
      anchorId,
    };
  }

  if (modKey) {
    const selectedIds = currentSelectedIds.includes(clickedId)
      ? currentSelectedIds.filter((id) => id !== clickedId)
      : [...currentSelectedIds, clickedId];
    return {
      selectedIds,
      anchorId: clickedId,
    };
  }

  return {
    selectedIds: [clickedId],
    anchorId: clickedId,
  };
}

/**
 * Resolves the ordered list of node IDs to include in a sidebar-to-Chat drag
 * payload. When the dragged row belongs to a multi-selection (`>= 2` items),
 * visible rows lead in top-to-bottom display order followed by any selected
 * rows currently hidden inside collapsed sections.
 */
export function resolveOrderedSidebarBatchIds(
  orderedVisibleIds: readonly string[],
  selectedIdSet: ReadonlySet<string>,
  activeId?: string,
): string[] {
  if (activeId !== undefined && !selectedIdSet.has(activeId)) {
    return [activeId];
  }
  if (selectedIdSet.size <= 1) {
    return activeId !== undefined ? [activeId] : Array.from(selectedIdSet);
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of orderedVisibleIds) {
    if (selectedIdSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of selectedIdSet) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

/**
 * Filters candidate node IDs down to live nodes that are unlocked and have
 * unlocked container ancestry (matching `deleteNodes` canvas rules).
 */
export function filterDeletableSidebarNodeIds(
  nodes: readonly Node[],
  candidateIds: readonly string[],
): string[] {
  if (candidateIds.length === 0) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return candidateIds.filter((id) => hasUnlockedAncestry(byId, id));
}

export interface SidebarSelectionStoreState {
  canvasId: string;
  /**
   * Explicit sidebar selection IDs in Studio mode, or `null` when no explicit
   * Studio sidebar selection session is active (rows fall back to highlighting
   * the active Preview tab).
   */
  selectedIds: string[] | null;
  anchorId: string | null;
  setSelection: (
    canvasId: string,
    selectedIds: readonly string[] | null,
    anchorId: string | null,
  ) => void;
  clearSelection: () => void;
  pruneToNodeIds: (canvasId: string, liveNodeIds: ReadonlySet<string>) => void;
}

export const useSidebarSelectionStore = create<SidebarSelectionStoreState>(
  (set) => ({
    canvasId: '',
    selectedIds: null,
    anchorId: null,
    setSelection: (canvasId, selectedIds, anchorId) =>
      set({
        canvasId,
        selectedIds:
          selectedIds === null ? null : Array.from(new Set(selectedIds)),
        anchorId,
      }),
    clearSelection: () =>
      set((state) => {
        if (
          state.canvasId === '' &&
          state.selectedIds === null &&
          state.anchorId === null
        ) {
          return state;
        }
        return {
          canvasId: '',
          selectedIds: null,
          anchorId: null,
        };
      }),
    pruneToNodeIds: (canvasId, liveNodeIds) =>
      set((state) => {
        if (state.canvasId !== canvasId) {
          return state;
        }
        const nextAnchorId =
          state.anchorId !== null && liveNodeIds.has(state.anchorId)
            ? state.anchorId
            : null;
        if (state.selectedIds === null) {
          if (nextAnchorId === state.anchorId) {
            return state;
          }
          return { ...state, anchorId: nextAnchorId };
        }
        const filtered = state.selectedIds.filter((id) => liveNodeIds.has(id));
        // If a non-empty explicit selection had every member deleted from the
        // Space, exit the explicit selection session cleanly.
        const nextSelectedIds =
          state.selectedIds.length > 0 && filtered.length === 0
            ? null
            : filtered.length === state.selectedIds.length
              ? state.selectedIds
              : filtered;
        if (
          nextSelectedIds === state.selectedIds &&
          nextAnchorId === state.anchorId
        ) {
          return state;
        }
        return {
          ...state,
          selectedIds: nextSelectedIds,
          anchorId: nextAnchorId,
        };
      }),
  }),
);

/**
 * Clears an active Studio sidebar selection session when the user presses
 * plain `Escape` outside editable controls and open menus/dialogs.
 */
export function useStudioSidebarEscapeClear(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isEditableTarget(event.target)
      ) {
        return;
      }
      if (
        typeof document !== 'undefined' &&
        document.querySelector(
          '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      useSidebarSelectionStore.getState().clearSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
