// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ignoreStrayFirstMove } from './TabPointerSensor';

function pointer(type: string, x: number, y: number, at: number): MouseEvent {
  const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
  Object.defineProperty(event, 'timeStamp', { value: at });
  return event;
}

describe('ignoreStrayFirstMove', () => {
  const onMove = vi.fn();
  let stop = () => {};

  function press(): void {
    document.addEventListener('pointermove', onMove);
    stop = ignoreStrayFirstMove(pointer('pointerdown', 200, 10, 1000));
  }

  afterEach(() => {
    stop();
    document.removeEventListener('pointermove', onMove);
    onMove.mockClear();
  });

  it('drops a first move that jumps far right after the press', () => {
    press();
    document.body.dispatchEvent(pointer('pointermove', 579, 1117, 1001));
    expect(onMove).not.toHaveBeenCalled();

    // Only the first move is examined: the drag can still start on the next.
    document.body.dispatchEvent(pointer('pointermove', 900, 900, 1002));
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it('keeps a nearby first move', () => {
    press();
    document.body.dispatchEvent(pointer('pointermove', 206, 10, 1001));
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it('keeps a far first move that comes late', () => {
    press();
    document.body.dispatchEvent(pointer('pointermove', 600, 10, 1200));
    expect(onMove).toHaveBeenCalledTimes(1);
  });
});
