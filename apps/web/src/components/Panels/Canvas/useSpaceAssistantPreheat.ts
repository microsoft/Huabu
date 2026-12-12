// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';

import { preheatSpaceAssistant } from '@/api/spaceAssistant';
import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

/**
 * Start the Space's router when the Space is opened or switched to, so the
 * first message does not wait for a cold one. Does nothing, and asks the
 * Server for nothing more than the setting once, while the Space Assistant is off.
 */
export function useSpaceAssistantPreheat(canvasId: string | null): void {
  const enabled = useSpaceAssistantStore((state) => state.enabled);
  useEffect(() => {
    void useSpaceAssistantStore.getState().load();
  }, []);
  useEffect(() => {
    if (!enabled || !canvasId) return;
    // Best effort: a router that cannot start only means the first message waits for one.
    preheatSpaceAssistant(canvasId).catch((error: unknown) =>
      console.warn('Could not warm the Space Assistant', error),
    );
  }, [enabled, canvasId]);
}
