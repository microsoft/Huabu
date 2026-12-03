// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, it, expect } from 'vitest';

import { autoHeightKey } from '@huabu/shared/canvas-engine';

import { normalizeNodeHeights } from '../normalizeNodeHeights';

import type { Node } from '@xyflow/react';

const CONTENT = '# hello';
const KEY = autoHeightKey(node());

function node(overrides: Partial<Node> = {}): Node {
  return {
    id: 'n1',
    type: 'note',
    position: { x: 0, y: 0 },
    style: { width: 400 },
    data: { type: 'note', content: CONTENT },
    ...overrides,
  } as Node;
}

describe('normalizeNodeHeights', () => {
  it('brings an audio node saved at another height back to the type height', () => {
    const legacy = node({
      type: 'audio',
      data: { type: 'audio', src: 'a.mp3' },
      style: { width: 520, height: 56 },
      measured: { width: 520, height: 56 },
    });
    const [fixed] = normalizeNodeHeights([legacy]);
    expect(fixed.style).toEqual({ width: 520, height: 80 });
    expect(fixed.measured).toEqual({ width: 520 });
    const settled = [fixed];
    expect(normalizeNodeHeights(settled)).toBe(settled);
  });

  it('releases legacy Space preview heights and retains bounded width and identity', () => {
    const original = node({
      type: 'spacePreview',
      parentId: 'frame',
      data: { type: 'spacePreview', targetCanvasId: 'target' },
      style: { width: 480, height: 320 },
      measured: { width: 480, height: 320 },
    });
    const result = normalizeNodeHeights([original]);
    expect(result[0]).toMatchObject({
      id: original.id,
      position: original.position,
      parentId: 'frame',
      data: { targetCanvasId: 'target', widthMode: 'fixed' },
    });
    expect(result[0].style).toEqual({ width: 480 });
    expect(result[0].measured).toEqual({ width: 480 });
    expect(normalizeNodeHeights(result)).toBe(result);
  });
  it('keeps the persisted numeric seed for width-stale and legacy hints', () => {
    for (const measuredFor of [KEY, '10:legacy']) {
      const original = node({
        style: { width: 800, height: 321 },
        data: {
          content: CONTENT,
          heightMode: 'auto',
          autoHeight: { intrinsicHeight: 260, measuredFor },
        },
      });
      const [result] = normalizeNodeHeights([original]);
      expect(result.style?.height).toBe(321);
      expect(result.measured?.height).toBe(321);
      expect(result.data.autoHeight).toBe(original.data.autoHeight);
    }
  });

  it('infers auto from the legacy encoding — the absence of a height', () => {
    const [result] = normalizeNodeHeights([node()]);
    expect((result.data as { heightMode?: string }).heightMode).toBe('auto');
  });

  it('infers fixed from a persisted numeric height', () => {
    const [result] = normalizeNodeHeights([
      node({ style: { width: 400, height: 700 } }),
    ]);
    expect((result.data as { heightMode?: string }).heightMode).toBe('fixed');
    expect((result.style as { height?: number }).height).toBe(700);
  });

  it('gives an unmeasured auto note a positive height', () => {
    const [result] = normalizeNodeHeights([node()]);
    expect((result.style as { height?: number }).height).toBeGreaterThan(0);
  });

  it('materializes from a stored hint', () => {
    const [result] = normalizeNodeHeights([
      node({
        data: {
          type: 'note',
          content: CONTENT,
          autoHeight: { intrinsicHeight: 260, measuredFor: KEY },
        },
      }),
    ]);
    // 260 content plus 2px shell chrome, quantized.
    expect((result.style as { height?: number }).height).toBe(264);
  });

  it('never fabricates a hint, not even from the legacy measured height', () => {
    const [result] = normalizeNodeHeights([
      node({ data: { type: 'note', content: CONTENT, measuredHeight: 640 } }),
    ]);
    expect(
      (result.data as { autoHeight?: unknown }).autoHeight,
    ).toBeUndefined();
  });

  it('leaves text and question nodes to their own sizing mechanism', () => {
    const text = node({ id: 't1', type: 'text', data: { type: 'text' } });
    const [result] = normalizeNodeHeights([text]);
    expect(result).toBe(text);
  });

  it('returns the same array reference when nothing changes', () => {
    const nodes = normalizeNodeHeights([node()]);
    expect(normalizeNodeHeights(nodes)).toBe(nodes);
  });
});
