// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it } from 'vitest';

import {
  pointAnchor,
  releaseAnchor,
  resetPointerRelease,
} from './pointerAnchor';

const release = (x: number, y: number, button = 0) =>
  document.dispatchEvent(
    new MouseEvent('mouseup', {
      clientX: x,
      clientY: y,
      button,
      bubbles: true,
    }),
  );

afterEach(resetPointerRelease);

describe('releaseAnchor', () => {
  const selection = new DOMRect(100, 200, 300, 60);

  it('is the selection when nothing was released', () => {
    expect(releaseAnchor(selection)).toBe(selection);
  });

  it('is the release point when it is on the last line', () => {
    release(390, 255);
    const last = releaseAnchor(selection);
    expect(last).toMatchObject({ x: 390, width: 0 });
    expect(last.y + last.height / 2).toBe(255);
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

  it('turns a point into a line-high box centred on it', () => {
    const box = pointAnchor(50, 80);
    expect(box.width).toBe(0);
    expect(box.top + box.height / 2).toBe(80);
  });
});
