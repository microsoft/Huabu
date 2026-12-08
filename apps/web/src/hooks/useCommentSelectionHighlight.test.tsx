// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useCommentSelectionHighlight,
  type HighlightAnchor,
} from './useCommentSelectionHighlight';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NO_ANCHOR: HighlightAnchor = {
  quote: '',
  contextBefore: '',
  contextAfter: '',
};

function Probe({
  range,
  anchor = NO_ANCHOR,
}: {
  range: Range | undefined;
  anchor?: HighlightAnchor;
}) {
  useCommentSelectionHighlight(range, anchor);
  return null;
}

class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
  add(range: Range) {
    this.ranges.push(range);
  }
  clear() {
    this.ranges = [];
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

const render = (range: Range | undefined, anchor?: HighlightAnchor) =>
  act(() => root?.render(<Probe range={range} anchor={anchor} />));

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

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

  describe('when the page redraws the passage', () => {
    let page: HTMLDivElement;
    const select = (text: string) => {
      const node = page.querySelector('p')?.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, node.data.indexOf(text));
      range.setEnd(node, node.data.indexOf(text) + text.length);
      return range;
    };
    const anchor = (
      quote: string,
      before = '',
      after = '',
    ): HighlightAnchor => ({
      root: page,
      quote,
      contextBefore: before,
      contextAfter: after,
    });
    beforeEach(() => {
      page = document.createElement('div');
      page.innerHTML = '<p>Before the selected passage after.</p>';
      document.body.append(page);
    });
    afterEach(() => page.remove());

    it('finds the passage again by its text when its nodes are replaced', async () => {
      render(select('selected passage'), anchor('selected passage'));
      page.innerHTML =
        '<p>Before the <b>selected</b> passage after, and more.</p>';
      await settle();
      const [found] = registry.get('comment-selection')?.ranges ?? [];
      expect(found?.toString()).toBe('selected passage');
    });

    it('draws nothing while the passage is gone and again once it returns', async () => {
      render(select('selected passage'), anchor('selected passage'));
      page.innerHTML = '';
      await settle();
      expect(registry.get('comment-selection')?.ranges).toEqual([]);
      page.innerHTML = '<p>Back: selected passage.</p>';
      await settle();
      const [found] = registry.get('comment-selection')?.ranges ?? [];
      expect(found?.toString()).toBe('selected passage');
    });

    it('tells equal passages apart by the text around them', async () => {
      page.innerHTML = '<p>one same two</p>';
      render(select('same'), anchor('same', 'one', 'two'));
      page.innerHTML = '<p>zero same one</p><p>one same two</p>';
      await settle();
      const [found] = registry.get('comment-selection')?.ranges ?? [];
      expect(found?.startContainer.textContent).toBe('one same two');
    });

    it('leaves a range that is still intact alone', async () => {
      const range = select('selected passage');
      render(range, anchor('selected passage'));
      page.append(document.createElement('hr'));
      await settle();
      expect(registry.get('comment-selection')?.ranges).toEqual([range]);
    });
  });
});
