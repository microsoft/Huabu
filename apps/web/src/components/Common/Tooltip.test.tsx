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

  /** A press and release of one pointer, then the click and mouse events a touch screen adds. */
  const tap = async (trigger: Element | null, pointerType: string) => {
    const event = (type: string) => {
      const e = new MouseEvent(type, { bubbles: true });
      Object.defineProperty(e, 'pointerType', { value: pointerType });
      return e;
    };
    await act(async () => {
      trigger?.dispatchEvent(event('pointerdown'));
      trigger?.dispatchEvent(event('pointerup'));
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      // What a touch screen emulates after a tap must not close it again.
      trigger?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
  };

  const renderTrigger = (openOnTap: boolean) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <Tooltip content="Why it failed" openOnTap={openOnTap}>
          <div data-trigger>report.pdf</div>
        </Tooltip>,
      ),
    );
    return container.querySelector('[data-trigger]');
  };

  it('opens on a tap even when the canvas stops the pointer event first', async () => {
    // The canvas's own capture-phase listener sits between the root and the
    // target and swallows the press.
    const trigger = renderTrigger(true);
    container?.addEventListener(
      'pointerdown',
      (e) => e.stopPropagation(),
      true,
    );
    await tap(trigger, 'touch');
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  it.each([
    [true, 'touch', true],
    [true, 'mouse', false],
    [false, 'touch', false],
  ])(
    'with openOnTap %s, a %s press leaves it open: %s',
    async (openOnTap, pointerType, open) => {
      await tap(renderTrigger(openOnTap), pointerType);
      expect(!!document.body.querySelector('[role="tooltip"]')).toBe(open);
    },
  );
});
