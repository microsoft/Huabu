// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  getFrameAccentMarkerColor,
  getFrameHeaderMetrics,
  mapHeaderMetrics,
  placeOutsideHeading,
} from './frameHeaderMetrics';
import { shouldPreserveFrameAspectRatio } from './frameResizePolicy';

describe('shouldPreserveFrameAspectRatio', () => {
  it('locks a Hug Frame that directly contains media', () => {
    expect(
      shouldPreserveFrameAspectRatio({
        sizing: 'hug',
        hasMediaChild: true,
      }),
    ).toBe(true);
    expect(
      shouldPreserveFrameAspectRatio({
        sizing: undefined,
        hasMediaChild: true,
      }),
    ).toBe(true);
  });

  it('keeps non-media Hug Frames free-axis resizable', () => {
    expect(
      shouldPreserveFrameAspectRatio({
        sizing: 'hug',
        hasMediaChild: false,
      }),
    ).toBe(false);
  });

  it('keeps Manual Frames free-axis resizable when they contain media', () => {
    expect(
      shouldPreserveFrameAspectRatio({
        sizing: 'manual',
        hasMediaChild: true,
      }),
    ).toBe(false);
  });
});

describe('getFrameHeaderMetrics', () => {
  it('keeps the title anchor, moves around overlapping obstacles, and hides only when no gap fits', () => {
    const metrics = mapHeaderMetrics(
      getFrameHeaderMetrics(20, 1000, 24, 64),
      0.3,
      14,
      true,
    );
    expect(
      placeOutsideHeading(metrics, [{ left: 300, right: 500 }], 44, 0.3)?.left,
    ).toBe(20);
    const moved = placeOutsideHeading(
      metrics,
      [
        { left: 0, right: 300 },
        { left: 200, right: 450 },
      ],
      44,
      0.3,
    );
    expect(moved?.left).toBeCloseTo(450 + 4 / 0.3);
    expect(
      placeOutsideHeading(metrics, [{ left: 120, right: 900 }], 44, 0.3),
    ).toBeNull();
  });

  it.each([0.15, 0.235, 0.25, 0.45, 0.5, 0.9])(
    'keeps the entire outer heading on one side of the edge at %s',
    (zoom) => {
      const original = getFrameHeaderMetrics(20, 1912, 24, 64);
      const header = mapHeaderMetrics(original, zoom, 18, true);
      expect(header.left).toBe(20);
      if (zoom < 0.46) {
        expect((header.top + header.height) * zoom).toBeCloseTo(-6);
      } else {
        expect(header.top * zoom).toBeGreaterThanOrEqual(4);
        expect((64 - header.top - header.height) * zoom).toBeGreaterThanOrEqual(
          4,
        );
      }
    },
  );

  it.each([0.15, 0.25, 0.5, 0.9, 0.99, 1, 1.01, 2])(
    'keeps the map title clear of the normal first row at %s',
    (zoom) => {
      const original = getFrameHeaderMetrics(20, 940, 24, 64);
      const header = mapHeaderMetrics(original, zoom, 18);
      expect(header.fontSize * zoom).toBeCloseTo(18);
      const gap = (64 - header.top - header.height) * zoom;
      expect(gap).toBeCloseTo(Math.max(2, (64 * zoom - 21.6) / 2));
    },
  );

  it('centers the title inside the responsive header region', () => {
    expect(getFrameHeaderMetrics(40, 1380, 52, 152)).toEqual({
      left: 40,
      top: 45,
      height: 62,
      fontSize: 52,
      maxWidth: 1332,
    });
  });

  it('uses compact fallback metrics for an empty frame', () => {
    expect(getFrameHeaderMetrics(null, 400, 32, 64)).toEqual({
      left: 16,
      top: 13,
      height: 38,
      fontSize: 32,
      maxWidth: 376,
    });
  });

  describe('getFrameAccentMarkerColor', () => {
    it.each(['white', '#fff', '#ffffff', ' #FFFFFF ', 'WHITE'])(
      'uses a softer neutral foreground for white accent %s',
      (accent) => {
        expect(getFrameAccentMarkerColor(accent)).toBe('var(--fg-muted)');
      },
    );

    it.each(['#388388', '#E9C46A', '#A8A29E', 'var(--info)', 'crimson'])(
      'preserves the original accent %s without foreground mixing',
      (accent) => {
        expect(getFrameAccentMarkerColor(accent)).toBe(accent);
      },
    );

    it('uses the neutral marker color when the Frame has no accent', () => {
      expect(getFrameAccentMarkerColor(null)).toBe('var(--fg-muted)');
    });
  });

  it('preserves title size when a Manual Frame is narrow', () => {
    expect(getFrameHeaderMetrics(200, 80, 52, 152)).toEqual({
      left: 32,
      top: 45,
      height: 62,
      fontSize: 52,
      maxWidth: 48,
    });
  });

  it('changes vertical position only with the responsive tier', () => {
    expect(getFrameHeaderMetrics(28, 1380, 36, 96)).toEqual({
      left: 28,
      top: 27,
      height: 43,
      fontSize: 36,
      maxWidth: 1344,
    });
  });
});
