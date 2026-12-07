// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Vitest setup file. Runs before any test file is imported.
 *
 * The test environment is `happy-dom` (see `vitest.config.ts`) so the
 * web tests have access to a real `window` shim — required by browser
 * APIs that some of our modules touch at import time (DOM-only React
 * Flow internals, etc.). Add globally-needed test setup (matchers,
 * mocks) below.
 */

import { PropertySymbol, type Window as HappyWindow } from 'happy-dom';
import { afterAll } from 'vitest';

if (typeof document !== 'undefined') {
  // Vitest aliases `window` and `document.defaultView` to Node's global, whose
  // timers outlive the DOM. Use the actual Happy DOM window so its teardown
  // owns browser callbacks, including Milkdown's resolved readiness timers.
  const browserWindow = (
    document as unknown as {
      [PropertySymbol.window]: HappyWindow;
    }
  )[PropertySymbol.window];
  const originalTimers = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  globalThis.setTimeout = browserWindow.setTimeout.bind(
    browserWindow,
  ) as typeof setTimeout;
  globalThis.clearTimeout = browserWindow.clearTimeout.bind(browserWindow);
  globalThis.setInterval = browserWindow.setInterval.bind(
    browserWindow,
  ) as typeof setInterval;
  globalThis.clearInterval = browserWindow.clearInterval.bind(browserWindow);
  afterAll(async () => {
    await browserWindow.happyDOM.abort();
    Object.assign(globalThis, originalTimers);
  });
}

// ---------------------------------------------------------------------------
// Canvas 2D text-metrics stub.
//
// `@chenglou/pretext` (used by `utils/node/textMeasure`) measures text via a
// canvas 2D context. happy-dom does not implement `getContext('2d')`, so it
// returns null and pretext throws when setting `.font`. We provide a minimal,
// deterministic context: `measureText` returns a width proportional to the
// string length and the current font's px size. It is intentionally crude —
// tests that exercise font fitting assert against the SAME measurement path,
// so only determinism and monotonicity matter, not pixel accuracy.
// ---------------------------------------------------------------------------
if (typeof document !== 'undefined' && !document.doctype) {
  document.insertBefore(
    document.implementation.createDocumentType('html', '', ''),
    document.documentElement,
  );
}
if (typeof document !== 'undefined' && document.compatMode !== 'CSS1Compat') {
  Object.defineProperty(document, 'compatMode', {
    configurable: true,
    value: 'CSS1Compat',
  });
}

const measureCtx = {
  font: '10px sans-serif',
  measureText(text: string): TextMetrics {
    const match = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const size = match ? parseFloat(match[1]) : 10;
    const width = text.length * size * 0.6;
    return {
      width,
      actualBoundingBoxAscent: size * 0.8,
      actualBoundingBoxDescent: size * 0.2,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: width,
      fontBoundingBoxAscent: size * 0.8,
      fontBoundingBoxDescent: size * 0.2,
    } as TextMetrics;
  },
};

if (typeof HTMLCanvasElement !== 'undefined') {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function getContext(
    contextId: string,
    options?: unknown,
  ): unknown {
    if (contextId === '2d') return measureCtx;
    return originalGetContext.call(this, contextId as never, options as never);
  } as HTMLCanvasElement['getContext'];
}

// happy-dom 21 also exposes `OffscreenCanvas`, which pretext prefers over a
// DOM canvas. Without a canvas adapter its `getContext` returns null too, so
// it needs the same stub.
if (typeof OffscreenCanvas !== 'undefined') {
  const originalGetContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function getContext(
    contextId: string,
    options?: unknown,
  ): unknown {
    if (contextId === '2d') return measureCtx;
    return originalGetContext.call(this, contextId as never, options as never);
  } as OffscreenCanvas['getContext'];
}

export {};

if (typeof HTMLCanvasElement !== 'undefined') {
  const noop = () => {};
  const ctx2d = {
    fillRect: noop,
    clearRect: noop,
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData: noop,
    createImageData: () => ({ data: new Uint8ClampedArray(4) }),
    setTransform: noop,
    drawImage: noop,
    save: noop,
    fillText: noop,
    restore: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    stroke: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    arc: noop,
    fill: noop,
    font: measureCtx.font,
    measureText: measureCtx.measureText,
    transform: noop,
    rect: noop,
    clip: noop,
  };
  HTMLCanvasElement.prototype.getContext = function () {
    return ctx2d as unknown as RenderingContext;
  };
}
