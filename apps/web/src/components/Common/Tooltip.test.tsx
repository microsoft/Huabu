// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Tooltip } from './Tooltip';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

describe('Tooltip', () => {
  it('breaks the line where its text has a newline', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <Tooltip content={'Add to queue (Enter)\nSteer now (Ctrl+Enter)'}>
          <button type="button">Send</button>
        </Tooltip>,
      ),
    );
    const trigger = container.querySelector('button');
    await act(async () => trigger?.focus());
    await vi.waitFor(() => {
      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe(
        'Add to queue (Enter)\nSteer now (Ctrl+Enter)',
      );
      // The newline is kept on screen rather than collapsed into a space.
      expect(tooltip?.className).toContain('whitespace-pre-line');
    });
  });
});
