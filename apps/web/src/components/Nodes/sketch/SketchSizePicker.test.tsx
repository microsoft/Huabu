// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { FLOATING_CHROME_SELECTOR } from '@/components/Common/floatingChrome';

import { SketchSizePicker } from './SketchSizePicker';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  document.body.replaceChildren();
});

describe('SketchSizePicker', () => {
  it('marks both the portalled backdrop and slider panel as floating chrome when floating=false', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <SketchSizePicker
          floating={false}
          value={8}
          min={2}
          max={32}
          label="Stroke thickness"
          onChange={() => {}}
        />,
      );
    });

    const trigger = container.querySelector('button');
    expect(trigger).not.toBeNull();

    act(() => {
      trigger?.click();
    });

    const slider = document.body.querySelector('input[type="range"]');
    const backdrop = document.body.querySelector('div.fixed.inset-0.z-40');

    expect(slider).not.toBeNull();
    expect(backdrop).not.toBeNull();
    expect(slider?.closest(FLOATING_CHROME_SELECTOR)).not.toBeNull();
    expect(backdrop?.matches(FLOATING_CHROME_SELECTOR)).toBe(true);
  });
});
