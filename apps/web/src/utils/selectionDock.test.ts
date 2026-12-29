// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computeDockedPosition,
  readVisualViewportBounds,
  resolveDockBoundary,
} from './selectionDock';

describe('selectionDock', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('centers horizontally at the bottom edge when selection has sufficient clearance', () => {
    const result = computeDockedPosition({
      bounds: { left: 100, top: 40, right: 500, bottom: 700 },
      panelWidth: 160,
      panelHeight: 36,
      margin: 12,
      dock: { avoidRect: new DOMRect(140, 180, 200, 24) },
    });

    expect(result).toEqual({
      x: 220,
      y: 652,
      edge: 'bottom',
    });
  });

  it('flips to the top edge when selection approaches the bottom docked bar or native handles', () => {
    const result = computeDockedPosition({
      bounds: { left: 0, top: 48, right: 390, bottom: 760 },
      panelWidth: 140,
      panelHeight: 36,
      margin: 12,
      // Selection bottom is 680; 680 + 44 = 724 > maxY (712), while top edge (60..96) is clear.
      dock: { avoidRect: new DOMRect(24, 656, 240, 24) },
    });

    expect(result).toEqual({
      x: 125,
      y: 60,
      edge: 'top',
    });
  });

  it('clamps x to the left margin when panel exceeds available width', () => {
    const result = computeDockedPosition({
      bounds: { left: 20, top: 0, right: 200, bottom: 400 },
      panelWidth: 320,
      panelHeight: 120,
      margin: 12,
      dock: 'bottom',
    });

    expect(result).toEqual({
      x: 32,
      y: 268,
      edge: 'bottom',
    });
  });

  it('intersects visualViewport with a laid-out boundary and ignores unlaid-out 0x0 boundaries', () => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    vi.stubGlobal('visualViewport', {
      offsetLeft: 0,
      offsetTop: 20,
      width: 390,
      height: 480,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const unlaidOut = document.createElement('div');
    expect(readVisualViewportBounds(unlaidOut)).toEqual({
      left: 0,
      top: 20,
      right: 390,
      bottom: 500,
    });

    const pane = document.createElement('div');
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(40, 60, 310, 620),
    );
    expect(readVisualViewportBounds(pane)).toEqual({
      left: 40,
      top: 60,
      right: 350,
      bottom: 500,
    });
  });

  it('resolves in-place canvas nodes to data-canvas-root while keeping preview panes intact', () => {
    const canvasRoot = document.createElement('div');
    canvasRoot.setAttribute('data-canvas-root', '');
    const cardSurface = document.createElement('div');
    canvasRoot.appendChild(cardSurface);

    const previewPane = document.createElement('div');
    document.body.append(canvasRoot, previewPane);

    expect(resolveDockBoundary(cardSurface)).toBe(canvasRoot);
    expect(resolveDockBoundary(previewPane)).toBe(previewPane);
    expect(resolveDockBoundary(null)).toBeNull();
  });
});
