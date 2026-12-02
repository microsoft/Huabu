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
  const fire = (type: string, target: EventTarget = window) =>
    act(() => {
      target.dispatchEvent(new Event(type, { bubbles: true }));
    });

  beforeEach(() => {
    root = createRoot(document.createElement('div'));
    act(() => root.render(<Probe />));
  });
  afterEach(() => {
    fire('pointerup');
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
});
