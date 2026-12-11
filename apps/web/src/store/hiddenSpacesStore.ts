// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { useWorkspaceStore } from './workspaceStore';

const STORAGE_KEY_PREFIX = 'huabu.hiddenSpaces.';
const DEFAULT_WORKSPACE_SCOPE = '__default__';

function resolveWorkspaceScope(workspaceId: string | null): string {
  const trimmed = workspaceId?.trim();
  return trimmed || DEFAULT_WORKSPACE_SCOPE;
}

function readHiddenIds(workspaceId: string | null): string[] {
  try {
    const raw = window.localStorage.getItem(
      `${STORAGE_KEY_PREFIX}${resolveWorkspaceScope(workspaceId)}`,
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    );
  } catch {
    return [];
  }
}

function writeHiddenIdsForScope(scope: string, ids: readonly string[]) {
  try {
    const key = `${STORAGE_KEY_PREFIX}${scope}`;
    if (ids.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(ids));
    }
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

interface HiddenSpacesState {
  workspaceScope: string;
  hiddenCanvasIds: string[];
  showHiddenSpaces: boolean;
  hideSpace: (canvasId: string) => void;
  unhideSpace: (canvasId: string) => void;
  toggleHiddenSpace: (canvasId: string) => void;
  setShowHiddenSpaces: (show: boolean) => void;
  syncWorkspace: (workspaceId: string | null) => void;
}

const initialWorkspaceId =
  typeof useWorkspaceStore.getState === 'function'
    ? (useWorkspaceStore.getState()?.workspaceId ?? null)
    : null;

export const useHiddenSpacesStore = create<HiddenSpacesState>((set, get) => ({
  workspaceScope: resolveWorkspaceScope(initialWorkspaceId),
  hiddenCanvasIds: readHiddenIds(initialWorkspaceId),
  showHiddenSpaces: false,

  hideSpace: (canvasId) => {
    const trimmed = canvasId.trim();
    if (!trimmed) return;
    const state = get();
    if (state.hiddenCanvasIds.includes(trimmed)) return;
    const next = [...state.hiddenCanvasIds, trimmed];
    writeHiddenIdsForScope(state.workspaceScope, next);
    set({ hiddenCanvasIds: next });
  },

  unhideSpace: (canvasId) => {
    const trimmed = canvasId.trim();
    if (!trimmed) return;
    const state = get();
    if (!state.hiddenCanvasIds.includes(trimmed)) return;
    const next = state.hiddenCanvasIds.filter((id) => id !== trimmed);
    writeHiddenIdsForScope(state.workspaceScope, next);
    set({ hiddenCanvasIds: next });
  },

  toggleHiddenSpace: (canvasId) => {
    const state = get();
    if (state.hiddenCanvasIds.includes(canvasId.trim())) {
      state.unhideSpace(canvasId);
    } else {
      state.hideSpace(canvasId);
    }
  },

  setShowHiddenSpaces: (show) => {
    set({ showHiddenSpaces: show });
  },

  syncWorkspace: (workspaceId) => {
    const nextScope = resolveWorkspaceScope(workspaceId);
    if (get().workspaceScope === nextScope) return;
    set({
      workspaceScope: nextScope,
      hiddenCanvasIds: readHiddenIds(workspaceId),
      showHiddenSpaces: false,
    });
  },
}));

let prevWorkspaceId =
  typeof useWorkspaceStore.getState === 'function'
    ? (useWorkspaceStore.getState()?.workspaceId ?? null)
    : null;
if (typeof useWorkspaceStore.subscribe === 'function') {
  useWorkspaceStore.subscribe((state) => {
    if (state.workspaceId === prevWorkspaceId) return;
    prevWorkspaceId = state.workspaceId;
    useHiddenSpacesStore.getState().syncWorkspace(state.workspaceId);
  });
}
