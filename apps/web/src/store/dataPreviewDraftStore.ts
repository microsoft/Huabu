// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { getElectronBridge } from '@/hooks/useElectron';
import { isDesktopInputFrozen } from '@/utils/desktopInput';
import { pageLifecycle } from '@/utils/pageLifecycle';
import { isPreparingSpaceDeletion } from '@/utils/prepareSpaceDeletion';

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
  clearSessionsForCanvas: (canvasId: string) => void;
  reset: () => void;
}

export function dataPreviewDraftKey(
  canvasId: string | null | undefined,
  nodeId: string | null | undefined,
): string | null {
  if (!nodeId) return null;
  return `${canvasId ?? ''}:${nodeId}`;
}

export function parseDataPreviewDraftKey(
  key: string,
): { canvasId: string; nodeId: string } | null {
  const separator = key.indexOf(':');
  if (separator < 0) return null;
  const nodeId = key.slice(separator + 1);
  if (!nodeId) return null;
  return {
    canvasId: key.slice(0, separator),
    nodeId,
  };
}

export function isDataPreviewSessionDirty(
  session: DataPreviewDraftSession | undefined,
): boolean {
  return Boolean(session && session.draftText !== session.baselineText);
}

export interface DirtyDataPreviewDraftEntry {
  key: string;
  canvasId: string;
  nodeId: string;
  session: DataPreviewDraftSession;
}

export function getDirtyDataPreviewEntries(options?: {
  canvasId?: string | null;
  nodeIds?: Iterable<string>;
}): DirtyDataPreviewDraftEntry[] {
  const { sessions } = useDataPreviewDraftStore.getState();
  const nodeIdFilter = options?.nodeIds ? new Set(options.nodeIds) : null;
  const entries: DirtyDataPreviewDraftEntry[] = [];
  for (const [key, session] of Object.entries(sessions)) {
    if (!isDataPreviewSessionDirty(session)) continue;
    const parsed = parseDataPreviewDraftKey(key);
    if (!parsed) continue;
    if (
      options?.canvasId !== undefined &&
      parsed.canvasId !== (options.canvasId ?? '')
    ) {
      continue;
    }
    if (nodeIdFilter && !nodeIdFilter.has(parsed.nodeId)) continue;
    entries.push({
      key,
      canvasId: parsed.canvasId,
      nodeId: parsed.nodeId,
      session,
    });
  }
  return entries;
}

export function hasDirtyDataPreviewSessions(canvasId?: string | null): boolean {
  return (
    getDirtyDataPreviewEntries(
      canvasId !== undefined ? { canvasId } : undefined,
    ).length > 0
  );
}

export function isDataPreviewNodeDirty(
  canvasId: string | null | undefined,
  nodeId: string | null | undefined,
): boolean {
  const key = dataPreviewDraftKey(canvasId, nodeId);
  if (!key) return false;
  return isDataPreviewSessionDirty(
    useDataPreviewDraftStore.getState().sessions[key],
  );
}

export type DataDraftResolutionOutcome = 'saved' | 'discarded' | 'cancelled';

export interface DataDraftResolutionRequest {
  reason: 'close' | 'move';
  canvasId?: string | null;
  nodeIds?: string[];
  destinationTitle?: string;
  signal?: AbortSignal;
}

export class DataDraftResolutionCancelledError extends Error {
  readonly cancelled = true;

  constructor(message = 'Closing was cancelled.') {
    super(message);
    this.name = 'DataDraftResolutionCancelledError';
  }
}

export class UnsavedDataDraftError extends Error {
  constructor(
    message = 'Unsaved Data Node JSON draft changes must be saved or discarded before closing.',
  ) {
    super(message);
    this.name = 'UnsavedDataDraftError';
  }
}

export interface InteractiveDataDraftResolver {
  isMounted: () => boolean;
  isOpen: () => boolean;
  request: (
    request: DataDraftResolutionRequest,
  ) => Promise<DataDraftResolutionOutcome>;
  cancel: (reason?: 'close' | 'move') => void;
}

let interactiveDataDraftResolver: InteractiveDataDraftResolver | null = null;

export function registerInteractiveDataDraftResolver(
  resolver: InteractiveDataDraftResolver | null,
): void {
  interactiveDataDraftResolver = resolver;
}

export function isDataDraftResolutionHostMounted(): boolean {
  return interactiveDataDraftResolver?.isMounted() ?? false;
}

export function isDataDraftResolutionOpen(): boolean {
  return interactiveDataDraftResolver?.isOpen() ?? false;
}

export function requestDataDraftResolution(
  request: DataDraftResolutionRequest,
): Promise<DataDraftResolutionOutcome> {
  if (!interactiveDataDraftResolver?.isMounted() || request.signal?.aborted) {
    return Promise.resolve('cancelled');
  }
  return interactiveDataDraftResolver.request(request);
}

export function cancelDataDraftResolution(reason?: 'close' | 'move'): void {
  interactiveDataDraftResolver?.cancel(reason);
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
    clearSessionsForCanvas: (canvasId) =>
      set((state) => {
        const prefix = `${canvasId}:`;
        let changed = false;
        const sessions = { ...state.sessions };
        for (const key of Object.keys(sessions)) {
          if (key.startsWith(prefix)) {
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

pageLifecycle.register('data-preview-drafts', {
  flush: async () => {
    if (isPreparingSpaceDeletion()) return;
    if (getDirtyDataPreviewEntries().length === 0) return;

    if (!isDesktopInputFrozen() && interactiveDataDraftResolver?.isMounted()) {
      const outcome = await interactiveDataDraftResolver.request({
        reason: 'close',
      });
      if (outcome === 'cancelled') {
        throw new DataDraftResolutionCancelledError();
      }
      if (getDirtyDataPreviewEntries().length === 0) return;
    }

    throw new UnsavedDataDraftError();
  },
});
