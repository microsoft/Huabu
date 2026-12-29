// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, it, expect } from 'vitest';

import { awaitStableHeight, imagesReadyForMeasurement } from '../stability';

describe('awaitStableHeight', () => {
  it('accepts a value only after two consecutive samples agree', async () => {
    // ProseMirror reflows asynchronously, so the first frame after a
    // document swap is routinely wrong.
    const samples = [0, 120, 260, 260, 260];
    let index = 0;
    const result = await awaitStableHeight({
      sample: () => samples[Math.min(index++, samples.length - 1)],
      imagesSettled: () => true,
    });
    expect(result).toEqual({ height: 260, provisional: false });
  });

  it('resolves provisionally when an image has not decoded', async () => {
    const result = await awaitStableHeight({
      sample: () => 260,
      imagesSettled: () => false,
      deadlineMs: 0,
    });
    expect(result).toEqual({ height: 260, provisional: true });
  });

  it('always drains, even when the height never settles', async () => {
    let height = 0;
    const result = await awaitStableHeight({
      sample: () => (height += 50),
      imagesSettled: () => true,
      deadlineMs: 0,
    });
    expect(result.provisional).toBe(true);
    expect(result.height).toBeGreaterThan(0);
  });
});

describe('imagesReadyForMeasurement', () => {
  it('does not certify a diagram before its asynchronous rendering finishes', async () => {
    const root = document.createElement('div');
    root.innerHTML = '<div data-mermaid-pending="true"></div>';
    expect(imagesReadyForMeasurement(root)).toBe(false);
    expect(
      await awaitStableHeight({
        sample: () => 120,
        imagesSettled: () => imagesReadyForMeasurement(root),
        deadlineMs: 0,
      }),
    ).toEqual({ height: 120, provisional: true });
    root.firstElementChild?.removeAttribute('data-mermaid-pending');
    expect(imagesReadyForMeasurement(root)).toBe(true);
  });
  it('is true for a subtree with no images', () => {
    expect(imagesReadyForMeasurement(document.createElement('div'))).toBe(true);
  });

  it('waits for loading images unless both dimensions are reserved', () => {
    const root = document.createElement('div');
    const image = document.createElement('img');
    Object.defineProperty(image, 'complete', { value: false });
    root.appendChild(image);
    expect(imagesReadyForMeasurement(root)).toBe(false);
    image.width = 120;
    expect(imagesReadyForMeasurement(root)).toBe(false);
    image.height = 60;
    expect(imagesReadyForMeasurement(root)).toBe(true);
  });
});
