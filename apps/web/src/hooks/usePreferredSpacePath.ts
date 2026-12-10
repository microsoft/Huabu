// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback } from 'react';

import { useToolStore, type SpaceViewPreference } from '@/store/toolStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import {
  buildSpacePath,
  isMobileViewport,
  resolveEffectiveSpaceView,
  useIsMobileViewport,
  type SpaceView,
} from '@/utils/spaceRoute';

function isWorldSpace(canvasId: string, worldCanvasId: string | null): boolean {
  return worldCanvasId !== null && canvasId === worldCanvasId;
}

/**
 * Imperative resolver for event handlers navigating into an existing Space.
 * World always opens on `/canvas/:worldId`.
 */
export function resolvePreferredSpaceView(
  canvasId: string,
  preferenceOverride?: SpaceViewPreference,
  mobileOverride?: boolean,
): SpaceView {
  const worldCanvasId =
    typeof useWorkspaceStore.getState === 'function'
      ? useWorkspaceStore.getState().worldCanvasId
      : null;
  if (isWorldSpace(canvasId, worldCanvasId)) return 'canvas';
  const preference =
    preferenceOverride ??
    (typeof useToolStore.getState === 'function'
      ? useToolStore.getState().spaceViewPreference
      : 'auto');
  return resolveEffectiveSpaceView(
    preference,
    mobileOverride ?? isMobileViewport(),
  );
}

export function resolvePreferredSpacePath(
  canvasId: string,
  preferenceOverride?: SpaceViewPreference,
  mobileOverride?: boolean,
): string {
  return buildSpacePath(
    canvasId,
    resolvePreferredSpaceView(canvasId, preferenceOverride, mobileOverride),
  );
}

/**
 * Reactive resolver for `<Link>` surfaces rendering Space entry hrefs.
 */
export function usePreferredSpacePath(): (canvasId: string) => string {
  const preference = useToolStore((s) => s.spaceViewPreference);
  const worldCanvasId = useWorkspaceStore((s) => s.worldCanvasId);
  const mobile = useIsMobileViewport();
  const effectiveView = resolveEffectiveSpaceView(preference, mobile);

  return useCallback(
    (canvasId: string) =>
      buildSpacePath(
        canvasId,
        isWorldSpace(canvasId, worldCanvasId) ? 'canvas' : effectiveView,
      ),
    [effectiveView, worldCanvasId],
  );
}
