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

function Probe({
  range,
  root,
}: {
  range: Range | undefined;
  root?: Element | null;
}) {
  useCommentSelectionHighlight(range, root);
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

const render = (range: Range | undefined, scope?: Element | null) =>
  act(() => root?.render(<Probe range={range} root={scope} />));

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

const marked = () =>
  (registry.get('comment-selection')?.ranges ?? []).map((range) =>
    range.toString(),
  );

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
    /** A range over `text` in the first text node of the page's first paragraph. */
    const select = (text: string, within: ParentNode = page) => {
      const node = within.querySelector('p')?.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, node.data.indexOf(text));
      range.setEnd(node, node.data.indexOf(text) + text.length);
      return range;
    };
    beforeEach(() => {
      page = document.createElement('div');
      page.innerHTML = '<p>Before the selected passage after.</p>';
      document.body.append(page);
    });
    afterEach(() => page.remove());

    it('finds the passage again by its text when its nodes are replaced', async () => {
      render(select('selected passage'), page);
      page.innerHTML =
        '<p>Before the <b>selected</b> passage after, and more.</p>';
      await settle();
      expect(marked()).toEqual(['selected passage']);
    });

    it('draws nothing while the passage is gone and again once it returns', async () => {
      render(select('selected passage'), page);
      page.innerHTML = '';
      await settle();
      expect(marked()).toEqual([]);
      page.innerHTML = '<p>Back: selected passage.</p>';
      await settle();
      expect(marked()).toEqual(['selected passage']);
    });

    it('tells equal passages apart by the text around them', async () => {
      page.innerHTML = '<p>one same two</p>';
      render(select('same'), page);
      page.innerHTML = '<p>zero same one</p><p>one same two</p>';
      await settle();
      const [found] = registry.get('comment-selection')?.ranges ?? [];
      expect(found?.startContainer.textContent).toBe('one same two');
    });

    it('leaves a range that is still intact alone', async () => {
      const range = select('selected passage');
      render(range, page);
      page.append(document.createElement('hr'));
      await settle();
      expect(registry.get('comment-selection')?.ranges).toEqual([range]);
    });

    it('marks the passage again when an edit inside it is undone between surviving ends', async () => {
      page.innerHTML = '<p>Start</p><p>middle</p><p>End</p>';
      const first = page.querySelector('p:first-child')?.firstChild as Text;
      const last = page.querySelector('p:last-child')?.firstChild as Text;
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, last.data.length);
      render(range, page);
      const middle = page.querySelector('p:nth-child(2)') as HTMLElement;
      middle.textContent = 'changed';
      await settle();
      expect(marked()).toEqual([]);
      middle.textContent = 'middle';
      await settle();
      expect(marked().join('').replace(/\s+/g, '')).toBe('StartmiddleEnd');
    });

    it('reads a passage as the page renders it, whatever the model made of it', async () => {
      page.innerHTML = '<p>Use ![](x.png) and <span>E=mc²</span> here</p>';
      const paragraph = page.querySelector('p') as HTMLElement;
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      render(range, page);
      page.innerHTML = '<p>Use ![](x.png) and <span>E=mc²</span> here</p>';
      await settle();
      expect(marked().join('')).toBe('Use ![](x.png) and E=mc² here');
    });

    it('keeps a PDF passage on its own page when the same words are on another', async () => {
      page.innerHTML =
        '<div data-pdf-page-index="1"><p>Heading</p></div><div data-pdf-page-index="2"><p>Heading</p></div>';
      const second = page.querySelector('[data-pdf-page-index="2"]') as Element;
      render(select('Heading', second), page);
      // Page 2 is recycled; only page 1 still shows the words.
      second.innerHTML = '';
      await settle();
      expect(marked()).toEqual([]);
      second.innerHTML = '<p>Heading</p>';
      await settle();
      const [found] = registry.get('comment-selection')?.ranges ?? [];
      expect(
        found?.startContainer.parentElement
          ?.closest('[data-pdf-page-index]')
          ?.getAttribute('data-pdf-page-index'),
      ).toBe('2');
    });
  });
});
