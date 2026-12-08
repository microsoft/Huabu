// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { locateQuote } from './locateQuote';

let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => root.remove());

describe('locateQuote', () => {
  it('finds a passage that spans blocks, whatever separates them', () => {
    root.innerHTML = '<p>First line.</p><p>Second   line.</p><p>Third.</p>';
    const found = locateQuote(root, 'First line.\n\nSecond line.');
    expect(found?.toString().replace(/\s+/g, ' ')).toBe(
      'First line.Second   line.'.replace(/\s+/g, ' '),
    );
  });

  it('finds a passage split across inline elements', () => {
    root.innerHTML = '<p>Before <b>selected</b> passage after</p>';
    expect(locateQuote(root, 'selected passage')?.toString()).toBe(
      'selected passage',
    );
  });

  it('prefers the occurrence whose surroundings match', () => {
    root.innerHTML = '<p>aa same bb</p><p>cc same dd</p>';
    const found = locateQuote(root, 'same', 'cc', 'dd');
    expect(found?.startContainer.textContent).toBe('cc same dd');
  });

  it('is null when the passage is not there', () => {
    root.innerHTML = '<p>Something else.</p>';
    expect(locateQuote(root, 'selected passage')).toBeNull();
    expect(locateQuote(root, '   ')).toBeNull();
  });

  it('ignores marks drawn over the document', () => {
    root.innerHTML =
      '<p>selected passage</p><div data-annotation-marks="">selected passage</div>';
    const found = locateQuote(root, 'selected passage');
    expect(found?.startContainer.parentElement?.tagName).toBe('P');
  });
});

describe('locateQuote when the text does not single out one place', () => {
  it('is not found rather than guessed', () => {
    root.innerHTML = '<p>aa same bb</p><p>cc same dd</p>';
    expect(locateQuote(root, 'same')).toBeNull();
    expect(locateQuote(root, 'same', 'zz', 'zz')).toBeNull();
  });

  it('is found when the surroundings single it out, or it is the only one', () => {
    root.innerHTML = '<p>aa same bb</p><p>cc same dd</p>';
    expect(
      locateQuote(root, 'same', 'cc', '')?.startContainer.textContent,
    ).toBe('cc same dd');
    root.innerHTML = '<p>only same here</p>';
    expect(locateQuote(root, 'same')).not.toBeNull();
  });
});
