// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTreeKeyboardNav, type TreeNavRow } from './useTreeKeyboardNav';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ATTRIBUTE = 'data-test-row';

interface HarnessProps {
  rows: TreeNavRow[];
  onActivate: (id: string) => void;
  onSetCollapsed: (id: string, collapsed: boolean) => void;
  navigationState?: { focusedId: string | null };
  parentOf?: (id: string) => string | null | undefined;
  isPreferred?: (id: string) => boolean;
}

function Harness({ rows, ...options }: HarnessProps) {
  const ref = useRef<HTMLDivElement>(null);
  const nav = useTreeKeyboardNav({
    rows,
    containerRef: ref,
    rowAttribute: ATTRIBUTE,
    ...options,
  });
  return (
    <div ref={ref} role="tree">
      {rows.map((row) => (
        <div
          key={row.id}
          role="treeitem"
          aria-selected={false}
          {...{ [ATTRIBUTE]: row.id }}
          tabIndex={nav.tabIndexFor(row.id)}
          onFocus={() => nav.setFocusedId(row.id)}
          onKeyDown={(event) => nav.onRowKeyDown(row.id, event)}
        >
          {row.id}
          <input aria-label={`${row.id} field`} />
        </div>
      ))}
    </div>
  );
}

// Frame `f` (collapsible) holds `a` and `b`; `x` is a sibling after it.
const row = (
  id: string,
  parentId: string | null = null,
  collapsible = false,
  collapsed = false,
): TreeNavRow => ({ id, parentId, collapsible, collapsed });
const OPEN = [row('f', null, true), row('a', 'f'), row('b', 'f'), row('x')];

let container: HTMLDivElement;
let root: Root;
const onActivate = vi.fn();
const onSetCollapsed = vi.fn();

function render(props: Partial<HarnessProps> = {}) {
  act(() =>
    root.render(
      <Harness
        rows={OPEN}
        onActivate={onActivate}
        onSetCollapsed={onSetCollapsed}
        {...props}
      />,
    ),
  );
}
const el = (id: string) =>
  container.querySelector<HTMLElement>(`[${ATTRIBUTE}="${id}"]`)!;
const key = (id: string, name: string) =>
  act(() => {
    el(id).dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true }),
    );
  });
const tabStops = () =>
  [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    .filter((e) => e.tabIndex === 0)
    .map((e) => e.getAttribute(ATTRIBUTE));

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  onActivate.mockReset();
  onSetCollapsed.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('useTreeKeyboardNav', () => {
  it('keeps exactly one tab stop, on the first row to begin with', () => {
    render();
    expect(tabStops()).toEqual(['f']);
  });

  it('moves focus over the visible rows with the arrows, Home and End', () => {
    render();
    key('f', 'ArrowDown');
    expect(document.activeElement).toBe(el('a'));
    expect(tabStops()).toEqual(['a']);
    key('a', 'End');
    expect(document.activeElement).toBe(el('x'));
    key('x', 'ArrowDown'); // already last
    expect(document.activeElement).toBe(el('x'));
    key('x', 'ArrowUp');
    expect(document.activeElement).toBe(el('b'));
    key('b', 'Home');
    expect(document.activeElement).toBe(el('f'));
    key('f', 'ArrowUp'); // already first
    expect(document.activeElement).toBe(el('f'));
  });

  it('expands a collapsed row on Right and enters an expanded one', () => {
    render({
      rows: [row('f', null, true, true), row('x')],
    });
    key('f', 'ArrowRight');
    expect(onSetCollapsed).toHaveBeenCalledWith('f', false);

    onSetCollapsed.mockClear();
    render();
    key('f', 'ArrowRight');
    expect(onSetCollapsed).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(el('a'));

    // A row that cannot collapse does nothing on Right.
    key('a', 'ArrowRight');
    expect(document.activeElement).toBe(el('a'));
  });

  it('collapses an expanded row on Left and otherwise goes to the parent', () => {
    render();
    key('f', 'ArrowLeft');
    expect(onSetCollapsed).toHaveBeenCalledWith('f', true);

    key('b', 'ArrowLeft');
    expect(document.activeElement).toBe(el('f'));
    // A root row has no parent to go to.
    key('x', 'ArrowLeft');
    expect(document.activeElement).toBe(el('f'));
  });

  it.each(['Enter', ' '])('activates the row on %j', (name) => {
    render();
    key('b', name);
    expect(onActivate).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('leaves the keys of a control inside the row to that control', () => {
    render();
    const field = container.querySelector<HTMLInputElement>(
      'input[aria-label="a field"]',
    )!;
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onActivate).not.toHaveBeenCalled();
    expect(tabStops()).toEqual(['f']);
  });

  it('falls back to the nearest visible ancestor when the focused row goes away', () => {
    render();
    key('f', 'ArrowDown'); // tab stop on a
    expect(tabStops()).toEqual(['a']);

    // `f` collapsed: a and b are no longer visible.
    render({
      rows: [row('f', null, true, true), row('x')],
      parentOf: (id) => (id === 'a' || id === 'b' ? 'f' : null),
    });
    expect(tabStops()).toEqual(['f']);
  });

  it('traces a vanished row to its section without a parent lookup', () => {
    render();
    key('f', 'ArrowDown'); // tab stop on a, a child of f
    render({ rows: [row('x'), row('f', null, true, false)] });
    expect(tabStops()).toEqual(['f']);
  });

  it('prefers a selected row, then the first, when focus has no ancestor left', () => {
    render();
    key('f', 'ArrowDown');
    render({
      rows: [row('p'), row('q'), row('r')],
      isPreferred: (id) => id === 'q',
    });
    expect(tabStops()).toEqual(['q']);

    render({ rows: [row('m'), row('n')] });
    expect(tabStops()).toEqual(['m']);
  });

  it('remembers the focused row for a remount through the navigation state', () => {
    const navigationState = { focusedId: null as string | null };
    render({ navigationState });
    key('f', 'ArrowDown');
    expect(navigationState.focusedId).toBe('a');

    act(() => root.unmount());
    root = createRoot(container);
    render({ navigationState });
    expect(tabStops()).toEqual(['a']);
  });
});
