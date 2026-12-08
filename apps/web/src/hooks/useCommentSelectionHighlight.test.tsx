// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCommentSelectionHighlight } from './useCommentSelectionHighlight';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ range }: { range: Range | undefined }) {
  useCommentSelectionHighlight(range);
  return null;
}

class FakeHighlight {
  readonly ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let registry: Map<string, FakeHighlight>;

beforeEach(() => {
  registry = new Map();
  vi.stubGlobal('Highlight', FakeHighlight);
  vi.stubGlobal('CSS', { highlights: registry });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

const render = (range: Range | undefined) =>
  act(() => root?.render(<Probe range={range} />));

describe('useCommentSelectionHighlight', () => {
  it('marks the range while mounted and clears it after', () => {
    const range = document.createRange();
    render(range);
    const highlight = registry.get('comment-selection');
    expect(highlight?.ranges).toEqual([range]);
    act(() => root?.unmount());
    expect(registry.has('comment-selection')).toBe(false);
    root = createRoot(container as HTMLDivElement);
  });

  it('marks nothing without a range', () => {
    render(undefined);
    expect(registry.size).toBe(0);
  });

  it("leaves a newer form's mark alone when it unmounts late", () => {
    const first = document.createRange();
    render(first);
    const replacement = new FakeHighlight(document.createRange());
    registry.set('comment-selection', replacement);
    act(() => root?.unmount());
    expect(registry.get('comment-selection')).toBe(replacement);
    root = createRoot(container as HTMLDivElement);
  });

  it('does nothing where the highlight API is missing', () => {
    vi.stubGlobal('CSS', {});
    expect(() => render(document.createRange())).not.toThrow();
  });
});
