// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import { renderMermaid } from '../mermaidRenderer';

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async () => ({ svg: '<svg viewBox="0 0 240 120"></svg>' })),
}));
vi.mock('mermaid', () => ({ default: mocks }));

const palette = {
  background: '#ffffff',
  foreground: '#191919',
  border: '#e6e6e6',
  accent: '#f2f8ff',
};

describe('Mermaid runtime boundary', () => {
  it('rejects oversized input without loading or running the renderer', async () => {
    await expect(renderMermaid('x'.repeat(50_001), palette)).rejects.toThrow(
      'too large',
    );
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  it('locks security settings and returns an isolated image with reserved dimensions', async () => {
    const image = await renderMermaid('flowchart LR\nA-->B', palette);
    expect(mocks.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: 'strict',
        htmlLabels: false,
        startOnLoad: false,
        suppressErrorRendering: true,
        maxEdges: 500,
        secure: expect.arrayContaining([
          'securityLevel',
          'dompurifyConfig',
          'htmlLabels',
          'themeCSS',
        ]),
      }),
    );
    expect(image).toEqual({
      src: expect.stringContaining('data:image/svg+xml;charset=utf-8,'),
      width: 240,
      height: 120,
    });
  });

  it('does not interleave global theme initialization across simultaneous renders', async () => {
    const order: string[] = [];
    mocks.initialize.mockImplementationOnce(() => {
      order.push('light');
    });
    mocks.initialize.mockImplementationOnce(() => {
      order.push('dark');
    });
    mocks.render.mockImplementation(async () => {
      order.push('render');
      await Promise.resolve();
      order.push('done');
      return { svg: '<svg viewBox="0 0 240 120"></svg>' };
    });
    await Promise.all([
      renderMermaid('flowchart LR\nA-->B', palette),
      renderMermaid('flowchart LR\nB-->C', {
        ...palette,
        background: '#202020',
      }),
    ]);
    expect(order).toEqual([
      'light',
      'render',
      'done',
      'dark',
      'render',
      'done',
    ]);
  });
});
