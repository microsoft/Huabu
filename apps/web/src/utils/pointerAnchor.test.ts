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

  it('is the release point when it is on the selection, whichever end it is', () => {
    release(120, 210);
    const first = releaseAnchor(selection);
    expect(first).toMatchObject({ x: 120, width: 0 });
    expect(first.y + first.height / 2).toBe(210);
    release(390, 255);
    expect(releaseAnchor(selection)).toMatchObject({ x: 390 });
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
