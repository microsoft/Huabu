// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { resolvePreferredSpacePath } from '@/hooks/usePreferredSpacePath';

import {
  buildSpacePath,
  isStudioPathname,
  parseSpaceRoute,
  resolveEffectiveSpaceView,
} from './spaceRoute';

describe('spaceRoute', () => {
  it('parses /canvas/:id and /studio/:id while ignoring unrelated paths', () => {
    expect(parseSpaceRoute('/canvas/space%201')).toEqual({
      view: 'canvas',
      canvasId: 'space 1',
    });
    expect(parseSpaceRoute('/studio/space-2')).toEqual({
      view: 'studio',
      canvasId: 'space-2',
    });
    expect(parseSpaceRoute('/spaces')).toBeNull();
    expect(parseSpaceRoute('/canvas/a/extra')).toBeNull();
    expect(parseSpaceRoute('/studio/')).toBeNull();
  });

  it('supports unbound /studio alongside /studio/:id via isStudioPathname', () => {
    expect(isStudioPathname('/studio')).toBe(true);
    expect(isStudioPathname('/studio/')).toBe(true);
    expect(isStudioPathname('/studio/space-2')).toBe(true);
    expect(isStudioPathname('/canvas/space-2')).toBe(false);
    expect(isStudioPathname('/spaces')).toBe(false);
  });

  it('builds encoded Space paths for both views', () => {
    expect(buildSpacePath('space a', 'canvas')).toBe('/canvas/space%20a');
    expect(buildSpacePath('space a', 'studio')).toBe('/studio/space%20a');
  });

  it('resolves Auto preference by viewport width while honoring explicit overrides', () => {
    expect(resolveEffectiveSpaceView('auto', true)).toBe('studio');
    expect(resolveEffectiveSpaceView('auto', false)).toBe('canvas');
    expect(resolveEffectiveSpaceView('studio', false)).toBe('studio');
    expect(resolveEffectiveSpaceView('canvas', true)).toBe('canvas');
  });

  it('resolves preferred Space paths by preference and viewport', () => {
    expect(resolvePreferredSpacePath('space-1', 'studio', false)).toBe(
      '/studio/space-1',
    );
    expect(resolvePreferredSpacePath('space-1', 'auto', true)).toBe(
      '/studio/space-1',
    );
    expect(resolvePreferredSpacePath('space-1', 'auto', false)).toBe(
      '/canvas/space-1',
    );
  });
});
