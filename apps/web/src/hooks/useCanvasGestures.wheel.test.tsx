// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ReactFlowProvider, useReactFlow, type Viewport } from '@xyflow/react';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_ZOOM, MIN_ZOOM } from '@/config/canvas';

import { useCanvasGestures } from './useCanvasGestures';

describe('canvas trackpad wheel ownership', () => {
  let host: HTMLDivElement;
  let image: HTMLImageElement;
  let root: Root;
  let viewport: Viewport;
  const nativeWheel = vi.fn();
  const setViewport = vi.fn(async (next: Viewport) => {
    viewport = next;
    return true;
  });

  function Harness() {
    const instance = useReactFlow();
    const instanceRef = useRef({
      ...instance,
      getViewport: () => viewport,
      setViewport,
    });
    const wrapperRef = useRef(host);
    useCanvasGestures(wrapperRef, instanceRef);
    return null;
  }

  function wheel(deltaY: number, ctrlKey = true) {
    const event = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY,
    });
    Object.defineProperties(event, {
      ctrlKey: { value: ctrlKey },
      clientX: { value: 120 },
      clientY: { value: 80 },
    });
    act(() => image.dispatchEvent(event));
    return event;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    viewport = { x: 10, y: 20, zoom: 1 };
    host = document.createElement('div');
    image = document.createElement('img');
    host.append(image);
    document.body.append(host);
    image.addEventListener('wheel', nativeWheel);
    const mount = document.createElement('div');
    host.append(mount);
    root = createRoot(mount);
    act(() =>
      root.render(
        <ReactFlowProvider>
          <Harness />
        </ReactFlowProvider>,
      ),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it.each([
    [MIN_ZOOM, 10],
    [MAX_ZOOM, -10],
    [1, 0],
  ])('owns unchanged pinch at zoom %s with delta %s', (zoom, delta) => {
    viewport = { ...viewport, zoom };
    expect(wheel(delta).defaultPrevented).toBe(true);
    expect(nativeWheel).not.toHaveBeenCalled();
    expect(setViewport).not.toHaveBeenCalled();
  });

  it('keeps the anchor finite through repeated zoom-out and reversal over an image', () => {
    const anchor = { x: 120, y: 80 };
    const flowPoint = {
      x: (anchor.x - viewport.x) / viewport.zoom,
      y: (anchor.y - viewport.y) / viewport.zoom,
    };
    for (const delta of [...Array<number>(50).fill(10), -10]) {
      expect(wheel(delta).defaultPrevented).toBe(true);
      expect(Number.isFinite(viewport.x)).toBe(true);
      expect(Number.isFinite(viewport.y)).toBe(true);
      expect(viewport.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
      expect(viewport.zoom).toBeLessThanOrEqual(MAX_ZOOM);
      expect(viewport.x + flowPoint.x * viewport.zoom).toBeCloseTo(anchor.x);
      expect(viewport.y + flowPoint.y * viewport.zoom).toBeCloseTo(anchor.y);
    }
    expect(viewport.zoom).toBeGreaterThan(MIN_ZOOM);
    expect(nativeWheel).not.toHaveBeenCalled();
  });

  it('leaves ordinary wheel scrolling to the native handler', () => {
    expect(wheel(10, false).defaultPrevented).toBe(false);
    expect(nativeWheel).toHaveBeenCalledOnce();
    expect(setViewport).not.toHaveBeenCalled();
  });
});
