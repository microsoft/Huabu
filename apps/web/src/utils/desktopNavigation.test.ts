// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { desktopNavigation, desktopNavigationPath } from './desktopNavigation';

import type { DesktopTabContext } from '@huabu/shared/desktop-tabs';

const home: DesktopTabContext = {
  role: 'home',
  workspaceId: 'w',
  canvasId: null,
};
const space: DesktopTabContext = {
  role: 'space',
  workspaceId: 'w',
  canvasId: 'a',
};
const location = (pathname: string) => ({
  pathname,
  search: '?node=n',
  hash: '#section',
  state: { previewNode: { canvasId: 'b', nodeId: 'n' } },
});

describe('desktop navigation routing', () => {
  it('leaves browser and same-Space navigation unchanged', () => {
    expect(desktopNavigation(undefined, location('/canvas/a'))).toBeNull();
    expect(desktopNavigation(undefined, location('/studio/a'))).toBeNull();
    expect(desktopNavigation(space, location('/canvas/a'))).toBeNull();
    expect(desktopNavigation(space, location('/studio/a'))).toBeNull();
    expect(desktopNavigation(home, location('/spaces'))).toBeNull();
  });

  it('opens Space routes in separate content pages without losing router state', () => {
    const target = desktopNavigation(space, location('/canvas/b'));
    expect(target).toEqual({
      canvasId: 'b',
      search: '?node=n',
      hash: '#section',
      state: location('').state,
    });
    expect(desktopNavigationPath(target!)).toBe('/canvas/b?node=n#section');
    expect(desktopNavigation(home, location('/canvas/b'))).toEqual(target);

    const studioTarget = desktopNavigation(space, location('/studio/b'));
    expect(studioTarget).toEqual({
      canvasId: 'b',
      spaceView: 'studio',
      search: '?node=n',
      hash: '#section',
      state: location('').state,
    });
    expect(desktopNavigationPath(studioTarget!)).toBe(
      '/studio/b?node=n#section',
    );
    expect(desktopNavigation(home, location('/studio/b'))).toEqual(
      studioTarget,
    );
  });

  it('returns to the existing Home for any route outside a Space', () => {
    const plain = (pathname: string) => ({
      ...location(pathname),
      state: null,
    });
    expect(desktopNavigation(space, plain('/'))).toEqual({ canvasId: null });
    expect(desktopNavigation(space, plain('/spaces'))).toEqual({
      canvasId: null,
    });
    expect(desktopNavigationPath({ canvasId: null })).toBe('/spaces');
  });

  it('hands Home the request that came with the navigation', () => {
    // E.g. a Space tab asking for the Home folder page, which only Home has.
    const state = { 'huabu.openHomeFolderSettings': true };
    expect(desktopNavigation(space, { ...location('/spaces'), state })).toEqual(
      { canvasId: null, state },
    );
  });

  it('decodes and re-encodes Space identities without altering their meaning', () => {
    const target = desktopNavigation(home, location('/canvas/space%20a'));
    expect(target?.canvasId).toBe('space a');
    expect(desktopNavigationPath(target!)).toBe(
      '/canvas/space%20a?node=n#section',
    );
  });
});
