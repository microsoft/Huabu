// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import type { CanvasSearchSource } from '@huabu/shared';

const renderers = new Map<string, Map<symbol, { active: boolean }>>();

function latestRenderer(nodeId: string): symbol | null {
  return (
    Array.from(renderers.get(nodeId) ?? [])
      .filter(([, entry]) => entry.active)
      .at(-1)?.[0] ?? null
  );
}

export type SearchSurfacePreference = 'canvas' | 'preview';

interface PreviewSearchState {
  /** Opaque search identity: a node ID, file target key, or view key. */
  nodeId: string | null;
  query: string;
  isOpen: boolean;
  focusInput: boolean;
  focusNonce: number;
  /** Most recently activated surface when DOM focus stays on a trigger control. */
  preferredSurface: SearchSurfacePreference;
  rendererOwner: symbol | null;
  navigationRequest: {
    occurrenceIndex: number;
    nonce: number;
    source?: CanvasSearchSource;
  } | null;
  navigationSequence: number;
  open: (nodeId: string) => void;
  reveal: (
    nodeId: string,
    query: string,
    occurrenceIndex: number,
    source?: CanvasSearchSource,
  ) => void;
  transferTarget: (fromNodeId: string, toNodeId: string) => void;
  setPreferredSurface: (surface: SearchSurfacePreference) => void;
  registerRenderer: (nodeId: string, owner: symbol) => () => void;
  consumeNavigation: (nonce: number) => void;
  close: () => void;
  setQuery: (query: string) => void;
}

export const usePreviewSearchStore = create<PreviewSearchState>((set, get) => ({
  nodeId: null,
  query: '',
  isOpen: false,
  focusInput: false,
  focusNonce: 0,
  preferredSurface: 'canvas',
  navigationRequest: null,
  navigationSequence: 0,
  rendererOwner: null,
  registerRenderer: (nodeId, owner) => {
    let owners = renderers.get(nodeId);
    if (!owners) {
      owners = new Map();
      renderers.set(nodeId, owners);
    }
    const registration = { active: true };
    owners.delete(owner);
    owners.set(owner, registration);
    if (get().nodeId === nodeId) set({ rendererOwner: owner });
    return () => {
      registration.active = false;
      // Effect replay renews the registration before this disposal checkpoint.
      queueMicrotask(() => {
        const current = renderers.get(nodeId);
        if (current?.get(owner) !== registration) return;
        current.delete(owner);
        if (current.size === 0) renderers.delete(nodeId);
        const state = get();
        if (state.nodeId !== nodeId || state.rendererOwner !== owner) return;
        const remaining = latestRenderer(nodeId);
        if (remaining) set({ rendererOwner: remaining });
        else state.close();
      });
    };
  },
  open: (nodeId) =>
    set((state) => ({
      nodeId,
      query: state.isOpen && state.nodeId === nodeId ? state.query : '',
      isOpen: true,
      focusInput: true,
      focusNonce: state.focusNonce + 1,
      preferredSurface: 'preview',
      navigationRequest: null,
      rendererOwner: latestRenderer(nodeId),
    })),
  reveal: (nodeId, query, occurrenceIndex, source) =>
    set((state) => {
      const nonce = state.navigationSequence + 1;
      return {
        nodeId,
        query: query.trim(),
        isOpen: true,
        focusInput: false,
        navigationSequence: nonce,
        navigationRequest: { occurrenceIndex, nonce, source },
        rendererOwner: latestRenderer(nodeId),
      };
    }),
  transferTarget: (fromNodeId, toNodeId) =>
    set((state) =>
      state.isOpen && state.nodeId === fromNodeId
        ? {
            nodeId: toNodeId,
            navigationRequest: null,
            rendererOwner: latestRenderer(toNodeId),
          }
        : {},
    ),
  setPreferredSurface: (preferredSurface) =>
    set((state) =>
      state.preferredSurface === preferredSurface ? {} : { preferredSurface },
    ),
  consumeNavigation: (nonce) =>
    set((state) =>
      state.navigationRequest?.nonce === nonce
        ? { navigationRequest: null }
        : {},
    ),
  close: () =>
    set({
      nodeId: null,
      query: '',
      isOpen: false,
      focusInput: false,
      navigationRequest: null,
      rendererOwner: null,
    }),
  setQuery: (query) => set({ query, navigationRequest: null }),
}));
