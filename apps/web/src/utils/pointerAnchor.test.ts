// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it } from 'vitest';

import {
  pointAnchor,
  releaseAnchor,
  resetPointerRelease,
} from './pointerAnchor';

const release = (x: number, y: number, button = 0, target: Node = document) =>
  target.dispatchEvent(
    new MouseEvent('mouseup', {
      clientX: x,
      clientY: y,
      button,
      bubbles: true,
    }),
  );

afterEach(() => {
  resetPointerRelease();
  document.body.replaceChildren();
});

describe('releaseAnchor', () => {
  const selection = new DOMRect(100, 200, 300, 60);

  it('is the selection when nothing was released', () => {
    expect(releaseAnchor(selection)).toBe(selection);
  });

  it('on the last line, sits under the release point and spans from the selection top', () => {
    release(390, 255);
    const last = releaseAnchor(selection);
    expect(last).toMatchObject({ x: 390, width: 0, top: selection.top });
    expect(last.bottom).toBe(255 + 10);
  });

  it('lines up with the release point but sits under the whole selection when it is above the last line', () => {
    release(120, 210);
    const above = releaseAnchor(selection);
    expect(above).toMatchObject({ x: 120, width: 0 });
    expect(above.top).toBe(selection.top);
    expect(above.bottom).toBe(selection.bottom);
  });

  it('allows a little slack beside the selection', () => {
    release(410, 270);
    expect(releaseAnchor(selection)).toMatchObject({ x: 410 });
  });

  it('is the selection when the release was elsewhere, as for a keyboard selection', () => {
    release(700, 500);
    expect(releaseAnchor(selection)).toBe(selection);
  });

  it('ignores other buttons and an undefined selection', () => {
    release(120, 210, 2);
    expect(releaseAnchor(selection)).toBe(selection);
    release(120, 210);
    expect(releaseAnchor(undefined)).toBeUndefined();
  });

  it('follows the selection when it moves, as when the page scrolls', () => {
    release(390, 255);
    releaseAnchor(selection);
    const scrolled = new DOMRect(100, 150, 300, 60);
    expect(releaseAnchor(scrolled)).toMatchObject({ x: 390, top: 150 });
    expect(releaseAnchor(scrolled).bottom).toBe(205 + 10);
  });

  it('ignores a release on floating chrome', () => {
    release(120, 210);
    const chrome = document.createElement('div');
    chrome.setAttribute('data-floating-chrome', '');
    document.body.append(chrome);
    release(390, 255, 0, chrome);
    expect(releaseAnchor(selection)).toMatchObject({ x: 120 });
  });

  it('is forgotten when the selection is then changed from the keyboard', () => {
    release(120, 210);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true }),
    );
    expect(releaseAnchor(selection)).toBe(selection);
  });

  it('is forgotten when a touch selection follows, and touch compatibility mouse events are not releases', () => {
    release(120, 210);
    const touch = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(touch, 'pointerType', { value: 'touch' });
    document.dispatchEvent(touch);
    expect(releaseAnchor(selection)).toBe(selection);
    release(120, 210);
    expect(releaseAnchor(selection)).toBe(selection);
    const mouse = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(mouse, 'pointerType', { value: 'mouse' });
    document.dispatchEvent(mouse);
    release(120, 210);
    expect(releaseAnchor(selection)).toMatchObject({ x: 120 });
  });

  it('is kept when only a modifier is pressed', () => {
    release(120, 210);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    expect(releaseAnchor(selection)).toMatchObject({ x: 120 });
  });

  it('turns a point into a line-high box centred on it', () => {
    const box = pointAnchor(50, 80);
    expect(box.width).toBe(0);
    expect(box.top + box.height / 2).toBe(80);
  });
});
