// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import type { CanvasNodeType } from '@huabu/shared';
import type { NodeChange } from '@xyflow/react';

/**
 * A card that stands where an imported file's node will appear while the
 * file uploads. It lives only in this tab: it is never saved or synced, and
 * the real node replaces it once the upload finishes.
 *
 * The canvas hands it to React Flow as a node of its own type, so it is
 * selected and dragged by the same code as a real node; its state stays
 * here and never enters the canvas store.
 *
 * A type alias, not an interface: React Flow requires node data to be
 * assignable to an index signature.
 */
export type ImportPlaceholder = {
  id: string;
  canvasId: string;
  nodeType: CanvasNodeType;
  name: string;
  /** Flow-space rectangle the node is expected to take. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Object URL of the local image, shown until the upload finishes. */
  previewUrl?: string;
  /** What the card says while it waits, in place of the upload wording. */
  status?: string;
  /** Set when the upload failed; the card then offers retry and remove. */
  error?: string;
  retry?: () => void;
  selected?: boolean;
  dragging?: boolean;
  /** The user dragged it, so its position is theirs and not a default. */
  moved?: boolean;
};

/** React Flow node type of a card, and the prefix of every card id. */
export const IMPORT_PLACEHOLDER_NODE_TYPE = 'importPlaceholder';
export const IMPORT_PLACEHOLDER_ID_PREFIX = 'import-';

export const isImportPlaceholderId = (id: string) =>
  id.startsWith(IMPORT_PLACEHOLDER_ID_PREFIX);

interface ImportPlaceholderState {
  placeholders: ImportPlaceholder[];
  show: (placeholder: ImportPlaceholder) => void;
  update: (id: string, patch: Partial<ImportPlaceholder>) => void;
  remove: (id: string) => void;
  /** Apply React Flow's select and position changes for cards. */
  applyNodeChanges: (changes: NodeChange[]) => void;
  /** Select every card of a Space, or none of them. */
  setAllSelected: (canvasId: string | undefined, selected: boolean) => void;
  /** Remove the selected cards of a Space; returns how many there were. */
  removeSelected: (canvasId: string | undefined) => number;
}

export const useImportPlaceholderStore = create<ImportPlaceholderState>(
  (set, get) => ({
    placeholders: [],
    show: (placeholder) =>
      set({ placeholders: [...get().placeholders, placeholder] }),
    update: (id, patch) =>
      set({
        placeholders: get().placeholders.map((item) =>
          item.id === id ? { ...item, ...patch } : item,
        ),
      }),
    remove: (id) => {
      const removed = get().placeholders.find((item) => item.id === id);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      set({
        placeholders: get().placeholders.filter((item) => item !== removed),
      });
    },
    applyNodeChanges: (changes) => {
      const patches = new Map<string, Partial<ImportPlaceholder>>();
      for (const change of changes) {
        if (change.type === 'select') {
          patches.set(change.id, {
            ...patches.get(change.id),
            selected: change.selected,
          });
        } else if (change.type === 'position') {
          patches.set(change.id, {
            ...patches.get(change.id),
            ...(change.position && {
              x: change.position.x,
              y: change.position.y,
              moved: true,
            }),
            dragging: change.dragging === true,
          });
        }
      }
      if (!patches.size) return;
      set({
        placeholders: get().placeholders.map((item) => {
          const patch = patches.get(item.id);
          return patch ? { ...item, ...patch } : item;
        }),
      });
    },
    setAllSelected: (canvasId, selected) => {
      const { placeholders } = get();
      if (
        !placeholders.some(
          (item) =>
            item.canvasId === canvasId && Boolean(item.selected) !== selected,
        )
      )
        return;
      set({
        placeholders: placeholders.map((item) =>
          item.canvasId === canvasId && Boolean(item.selected) !== selected
            ? { ...item, selected }
            : item,
        ),
      });
    },
    removeSelected: (canvasId) => {
      const selected = get().placeholders.filter(
        (item) => item.canvasId === canvasId && item.selected,
      );
      for (const item of selected) get().remove(item.id);
      return selected.length;
    },
  }),
);
