// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { StudioTopicProximity } from './studioTopicGeometry';
import { useStudioTopicGeometry } from './useStudioTopicGeometry';

import type { Node } from '@xyflow/react';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('isolates Spaces, ignores non-geometric changes, settles remote batches and cancels drag-time work', () => {
  vi.useFakeTimers();
  const update = vi.spyOn(StudioTopicProximity.prototype, 'updateSteps');
  const container = document.createElement('div');
  const root = createRoot(container);
  const node = (id: string, x: number): Node => ({
    id,
    type: 'note',
    position: { x, y: 0 },
    data: {},
  });
  let a = [node('a', 0)];
  const b = [node('b', 0)];
  function Probe() {
    const snapshots = useStudioTopicGeometry(
      new Map([
        ['A', a],
        ['B', b],
      ]),
      true,
    );
    return <span>{snapshots.get('A')?.rects.get('a')?.x}</span>;
  }
  const render = () => act(() => root.render(<Probe />));
  render();
  expect(update).toHaveBeenCalledTimes(2);
  a = [{ ...a[0], data: { content: 'typing', status: 'running' } }];
  render();
  act(() => vi.advanceTimersByTime(500));
  expect(update).toHaveBeenCalledTimes(2);
  a = [{ ...a[0], position: { x: 100, y: 0 } }];
  render();
  act(() => vi.advanceTimersByTime(200));
  a = [{ ...a[0], data: { content: 'another edit' } }];
  render();
  act(() => vi.advanceTimersByTime(100));
  expect(update).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('100');
  a = [{ ...a[0], position: { x: 200, y: 0 } }];
  render();
  a = [{ ...a[0], dragging: true }];
  render();
  act(() => vi.advanceTimersByTime(500));
  expect(update).toHaveBeenCalledTimes(3);
  a = [{ ...a[0], dragging: false }];
  render();
  act(() => vi.advanceTimersByTime(300));
  expect(update).toHaveBeenCalledTimes(4);
  expect(container.textContent).toBe('200');
  a = [{ ...a[0], position: { x: 300, y: 0 } }];
  render();
  act(() => root.unmount());
  act(() => vi.advanceTimersByTime(500));
  expect(update).toHaveBeenCalledTimes(4);
});

it('rebuilds proximity when Sketch eligibility changes without changing the node array', () => {
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  const nodes: Node[] = [
    {
      id: 'b',
      type: 'note',
      position: { x: 0, y: 0 },
      style: { width: 100, height: 100 },
      data: {},
    },
    {
      id: 'a-sketch',
      type: 'sketch',
      position: { x: 450, y: 0 },
      style: { width: 100, height: 100 },
      data: {},
    },
    {
      id: 'c',
      type: 'note',
      position: { x: 900, y: 0 },
      style: { width: 100, height: 100 },
      data: {},
    },
  ];
  const sources = new Map([['A', nodes]]);
  let includeSketches = false;
  function Probe() {
    const snapshots = useStudioTopicGeometry(sources, true, includeSketches);
    return <span>{snapshots.get('A')?.affinities.length}</span>;
  }
  const render = () => act(() => root.render(<Probe />));
  render();
  expect(container.textContent).toBe('0');
  includeSketches = true;
  render();
  act(() => vi.advanceTimersByTime(300));
  expect(container.textContent).toBe('2');
  includeSketches = false;
  render();
  act(() => vi.advanceTimersByTime(300));
  expect(container.textContent).toBe('0');
  act(() => root.unmount());
});
