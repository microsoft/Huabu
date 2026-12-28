// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';
import { create } from 'zustand';

import { getSpaceAssistantSettings } from '@/api/spaceAssistant';

interface SpaceAssistantState {
  /** Whether the person has the Space Assistant on; off until the settings load. */
  enabled: boolean;
  loaded: boolean;
  load: () => Promise<void>;
  setEnabled: (enabled: boolean) => void;
}

let loading: Promise<void> | null = null;

export const useSpaceAssistantStore = create<SpaceAssistantState>((set) => ({
  enabled: false,
  loaded: false,
  load: () => {
    // Asked once per page; a save in Settings updates it directly.
    if (useSpaceAssistantStore.getState().loaded) return Promise.resolve();
    loading ??= getSpaceAssistantSettings()
      .then((settings) => set({ enabled: settings.enabled, loaded: true }))
      .catch((error: unknown) => {
        // Off is the safe reading of a setting that cannot be read.
        console.warn('Could not load the Space Assistant settings', error);
        set({ enabled: false, loaded: true });
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  },
  setEnabled: (enabled) => set({ enabled, loaded: true }),
}));

/**
 * Whether the Space Assistant is on. Reads the setting once per page when
 * nothing else has, so a surface opened directly (a Studio page, a preview)
 * does not wait for Settings or a Canvas to load it.
 */
export function useSpaceAssistantEnabled(): boolean {
  useEffect(() => {
    void useSpaceAssistantStore.getState().load();
  }, []);
  return useSpaceAssistantStore((state) => state.enabled);
}
