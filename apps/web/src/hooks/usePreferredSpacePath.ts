// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback } from 'react';

import { useToolStore, type SpaceViewPreference } from '@/store/toolStore';
import {
  buildSpacePath,
  isMobileViewport,
  resolveEffectiveSpaceView,
  useIsMobileViewport,
  type SpaceView,
} from '@/utils/spaceRoute';

/**
 * Imperative resolver for event handlers navigating into an existing Space.
 */
export function resolvePreferredSpaceView(
  _canvasId: string,
  preferenceOverride?: SpaceViewPreference,
  mobileOverride?: boolean,
): SpaceView {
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
  const mobile = useIsMobileViewport();
  const effectiveView = resolveEffectiveSpaceView(preference, mobile);

  return useCallback(
    (canvasId: string) => buildSpacePath(canvasId, effectiveView),
    [effectiveView],
  );
}
