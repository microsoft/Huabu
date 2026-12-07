// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useParentPointerPressed } from './parentPointer';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useParentPointerPressed', () => {
  let root: Root;
  let pressed = false;
  function Probe() {
    pressed = useParentPointerPressed();
    return null;
  }
  const fire = (
    type: string,
    target: EventTarget = window,
    pointerId?: number,
  ) =>
    act(() => {
      target.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true }), { pointerId }),
      );
    });

  beforeEach(() => {
    root = createRoot(document.createElement('div'));
    act(() => root.render(<Probe />));
  });
  afterEach(() => {
    fire('blur');
    act(() => root.unmount());
  });

  it('is set from the press to the release', () => {
    expect(pressed).toBe(false);
    fire('pointerdown');
    expect(pressed).toBe(true);
    fire('pointerup');
    expect(pressed).toBe(false);
    fire('pointerdown');
    fire('pointercancel');
    expect(pressed).toBe(false);
  });

  it('sees a press that gesture code stops from bubbling', () => {
    const handle = document.createElement('div');
    document.body.append(handle);
    handle.addEventListener('pointerdown', (event) => event.stopPropagation());
    fire('pointerdown', handle);
    expect(pressed).toBe(true);
    handle.remove();
  });

  it('is cleared when the window loses focus, where a release is not reported', () => {
    fire('pointerdown');
    fire('blur');
    expect(pressed).toBe(false);
  });

  it('stays set until every pointer that went down has come up', () => {
    // Two touches in the application: lifting one leaves the other dragging.
    fire('pointerdown', window, 1);
    fire('pointerdown', window, 2);
    fire('pointerup', window, 1);
    expect(pressed).toBe(true);
    fire('pointercancel', window, 2);
    expect(pressed).toBe(false);
    // A release for a pointer that never went down here changes nothing.
    fire('pointerdown', window, 3);
    fire('pointerup', window, 9);
    expect(pressed).toBe(true);
  });

  it('already knows of a pointer that went down before anything asked', () => {
    // A resize began while no live page existed; one appears mid-gesture.
    act(() => root.unmount());
    fire('pointerdown', window, 7);
    root = createRoot(document.createElement('div'));
    act(() => root.render(<Probe />));
    expect(pressed).toBe(true);
  });
});
