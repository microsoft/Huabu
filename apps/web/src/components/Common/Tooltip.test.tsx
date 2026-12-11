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
      Object.defineProperties(e, {
        pointerType: { value: pointerType },
        pointerId: { value: 1 },
        isPrimary: { value: true },
      });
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

  const pointer = (
    type: string,
    init: { pointerId: number; isPrimary: boolean; clientX?: number },
  ) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      clientX: init.clientX ?? 0,
    });
    Object.defineProperties(event, {
      pointerType: { value: 'touch' },
      pointerId: { value: init.pointerId },
      isPrimary: { value: init.isPrimary },
    });
    return event;
  };

  it('does not take a pinch for a tap when the still finger lifts first', async () => {
    const trigger = renderTrigger(true);
    await act(async () => {
      trigger?.dispatchEvent(
        pointer('pointerdown', { pointerId: 1, isPrimary: true }),
      );
      trigger?.dispatchEvent(
        pointer('pointerdown', { pointerId: 2, isPrimary: false }),
      );
      // The first finger has moved; the second never did.
      trigger?.dispatchEvent(
        pointer('pointerup', { pointerId: 2, isPrimary: false }),
      );
      trigger?.dispatchEvent(
        pointer('pointerup', { pointerId: 1, isPrimary: true, clientX: 80 }),
      );
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('closes a tap-opened tooltip on a press elsewhere that its target never hears', async () => {
    const trigger = renderTrigger(true);
    await tap(trigger, 'touch');
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    // Like the canvas: an ancestor consumes the press on its way down.
    const canvas = document.createElement('div');
    const node = canvas.appendChild(document.createElement('div'));
    document.body.appendChild(canvas);
    canvas.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    await act(async () => {
      node.dispatchEvent(
        pointer('pointerdown', { pointerId: 3, isPrimary: true }),
      );
    });
    canvas.remove();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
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
