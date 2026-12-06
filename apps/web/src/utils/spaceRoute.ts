// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useState } from 'react';

import { useToolStore, type SpaceViewPreference } from '@/store/toolStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

export type SpaceView = 'canvas' | 'studio';

const MOBILE_SPACE_MAX_WIDTH = 768;
const MOBILE_VIEWPORT_QUERY = '(max-width: 767px)';
const SPACE_ROUTE_PATTERN = /^\/(canvas|studio)\/([^/]+)\/?$/;

export interface ParsedSpaceRoute {
  view: SpaceView;
  canvasId: string;
}

/**
 * Parse a `/canvas/:canvasId` or `/studio/:canvasId` pathname.
 */
export function parseSpaceRoute(
  pathname: string | null | undefined,
): ParsedSpaceRoute | null {
  if (!pathname) return null;
  const match = SPACE_ROUTE_PATTERN.exec(pathname);
  if (!match) return null;
  try {
    const canvasId = decodeURIComponent(match[2]);
    if (!canvasId) return null;
    return {
      view: match[1] as SpaceView,
      canvasId,
    };
  } catch {
    return null;
  }
}

export function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0) {
    return window.innerWidth < MOBILE_SPACE_MAX_WIDTH;
  }
  if (typeof window.matchMedia === 'function') {
    const mql = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    if (typeof mql?.matches === 'boolean') return mql.matches;
  }
  return false;
}

/**
 * Reactive `< 768px` viewport detector used for Studio mobile adaptation and
 * `Auto` default Space view resolution.
 */
export function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setIsMobile(isMobileViewport());
    sync();
    window.addEventListener('resize', sync);
    const mql =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(MOBILE_VIEWPORT_QUERY)
        : null;
    mql?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener('resize', sync);
      mql?.removeEventListener?.('change', sync);
    };
  }, []);

  return isMobile;
}

export function resolveEffectiveSpaceView(
  preference: SpaceViewPreference,
  mobileViewport: boolean,
): SpaceView {
  if (preference !== 'auto') return preference;
  return mobileViewport ? 'studio' : 'canvas';
}

export function buildSpacePath(
  canvasId: string,
  view: SpaceView = 'canvas',
): string {
  return `/${view}/${encodeURIComponent(canvasId)}`;
}

function isWorldSpace(canvasId: string, worldCanvasId: string | null): boolean {
  return worldCanvasId !== null && canvasId === worldCanvasId;
}

/**
 * Imperative resolver for event handlers navigating into a Space.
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
