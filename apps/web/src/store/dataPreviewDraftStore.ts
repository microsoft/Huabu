// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { getElectronBridge } from '@/hooks/useElectron';

import type { DataNodeSchemaV1 } from '@huabu/shared/data-node-validation';

export interface DataPreviewConflictState {
  latestRev: string;
  latestContent: string;
  latestSchema: DataNodeSchemaV1 | null;
}

export interface DataPreviewDraftSession {
  draftText: string;
  baselineText: string;
  baseRev: string;
  activeSchema: DataNodeSchemaV1 | null;
  saveError: string | null;
  conflict: DataPreviewConflictState | null;
}

interface DataPreviewDraftStoreState {
  sessions: Record<string, DataPreviewDraftSession>;
  setSession: (key: string, session: DataPreviewDraftSession) => void;
  patchSession: (
    key: string,
    updater: (
      current: DataPreviewDraftSession,
    ) => DataPreviewDraftSession | null,
  ) => void;
  clearSession: (key: string) => void;
  clearSessions: (keys: Iterable<string>) => void;
  reset: () => void;
}

export function dataPreviewDraftKey(
  canvasId: string | null | undefined,
  nodeId: string | null | undefined,
): string | null {
  if (!nodeId) return null;
  return `${canvasId ?? ''}:${nodeId}`;
}

export function isDataPreviewSessionDirty(
  session: DataPreviewDraftSession | undefined,
): boolean {
  return Boolean(session && session.draftText !== session.baselineText);
}

export const useDataPreviewDraftStore = create<DataPreviewDraftStoreState>(
  (set) => ({
    sessions: {},
    setSession: (key, session) =>
      set((state) => ({
        sessions: { ...state.sessions, [key]: session },
      })),
    patchSession: (key, updater) =>
      set((state) => {
        const current = state.sessions[key];
        if (!current) return state;
        const next = updater(current);
        if (next === current) return state;
        const sessions = { ...state.sessions };
        if (next === null) delete sessions[key];
        else sessions[key] = next;
        return { sessions };
      }),
    clearSession: (key) =>
      set((state) => {
        if (!(key in state.sessions)) return state;
        const sessions = { ...state.sessions };
        delete sessions[key];
        return { sessions };
      }),
    clearSessions: (keys) =>
      set((state) => {
        let changed = false;
        const sessions = { ...state.sessions };
        for (const key of keys) {
          if (key in sessions) {
            delete sessions[key];
            changed = true;
          }
        }
        return changed ? { sessions } : state;
      }),
    reset: () => set({ sessions: {} }),
  }),
);

let beforeUnloadAttached = false;

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  if (getElectronBridge()) return;
  const { sessions } = useDataPreviewDraftStore.getState();
  if (Object.values(sessions).some((s) => isDataPreviewSessionDirty(s))) {
    event.preventDefault();
    event.returnValue = '';
  }
}

function syncBeforeUnloadListener(): void {
  if (typeof window === 'undefined') return;
  const hasDirty = Object.values(
    useDataPreviewDraftStore.getState().sessions,
  ).some((s) => isDataPreviewSessionDirty(s));
  if (hasDirty && !beforeUnloadAttached) {
    window.addEventListener('beforeunload', handleBeforeUnload);
    beforeUnloadAttached = true;
  } else if (!hasDirty && beforeUnloadAttached) {
    window.removeEventListener('beforeunload', handleBeforeUnload);
    beforeUnloadAttached = false;
  }
}

useDataPreviewDraftStore.subscribe(syncBeforeUnloadListener);
