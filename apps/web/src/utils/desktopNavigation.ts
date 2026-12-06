// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type {
  DesktopTabContext,
  DesktopTabNavigation,
} from '@huabu/shared/desktop-tabs';

export function desktopNavigation(
  context: DesktopTabContext | undefined,
  location: { pathname: string; search: string; hash: string; state?: unknown },
): DesktopTabNavigation | null {
  if (!context || context.role === 'shell') return null;
  const match = /^\/(canvas|studio)\/([^/]+)\/?$/.exec(location.pathname);
  if (match) {
    const spaceView = match[1] as 'canvas' | 'studio';
    const canvasId = decodeURIComponent(match[2]);
    return canvasId === context.canvasId
      ? null
      : {
          canvasId,
          ...(spaceView === 'studio' ? { spaceView: 'studio' } : {}),
          search: location.search,
          hash: location.hash,
          state: location.state,
        };
  }
  if (context.role === 'space') {
    return {
      canvasId: null,
      homePath: location.pathname === '/setup' ? '/setup' : '/spaces',
      // Home acts on it, e.g. by opening the Switch Workspace dialog.
      ...(location.state !== undefined && location.state !== null
        ? { state: location.state }
        : {}),
    };
  }
  return null;
}

export function desktopNavigationPath(target: DesktopTabNavigation): string {
  const spacePrefix = target.spaceView === 'studio' ? 'studio' : 'canvas';
  return `${target.canvasId ? `/${spacePrefix}/${encodeURIComponent(target.canvasId)}` : (target.homePath ?? '/spaces')}${target.search ?? ''}${target.hash ?? ''}`;
}
